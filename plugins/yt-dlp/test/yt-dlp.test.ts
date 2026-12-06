import type {
  CheckContext,
  MediaExtractionRequest,
} from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  createYtDlpExtractor,
  estimatedYtDlpBytes,
  parseYtDlpInfo,
  ytDlpArgs,
} from '../src/extract.ts';
import plugin from '../src/index.ts';
import {
  installedYtDlp,
  installYtDlp,
  latestKnown,
  runtimePath,
} from '../src/install.ts';

const request = {
  url: new URL('https://example.com/watch'),
  download: true,
  maxBytes: 200 * 1024 ** 2,
  maxHeight: 480,
} satisfies MediaExtractionRequest;
const context = {
  proxyUrl: 'http://127.0.0.1:8123',
  outputDirectory: '/tmp/fixture',
  ffmpeg: '/tools/ffmpeg',
  signal: new AbortController().signal,
};

test('yt-dlp uses the guarded proxy, bundled node, ffmpeg, ranges and subtitle flags', () => {
  const info = ytDlpArgs(request, context, 'info');
  const value = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
  assert.ok(info.includes('--dump-single-json'));
  assert.equal(value(info, '--proxy'), context.proxyUrl);
  assert.equal(value(info, '--js-runtimes'), `node:${process.execPath}`);
  assert.equal(value(info, '--ffmpeg-location'), '/tools/ffmpeg');
  assert.equal(
    value(info, '--format'),
    'bv*[height<=480]+ba/b[height<=480]/wv*+ba/w',
  );
  assert.ok(!info.includes('--cookies'));
  const media = ytDlpArgs(
    { ...request, range: { start: 90, end: 150 } },
    { ...context, cookieFile: '/tmp/private-cookies' },
    'media',
  );
  assert.equal(value(media, '--download-sections'), '*90-150');
  assert.equal(value(media, '--max-filesize'), String(request.maxBytes));
  assert.equal(value(media, '--cookies'), '/tmp/private-cookies');
  assert.equal(value(media, '--merge-output-format'), 'mp4');
  const subtitles = ytDlpArgs(
    { ...request, download: false },
    context,
    'subtitles',
    'zh-TW',
  );
  for (const flag of [
    '--write-subs',
    '--write-auto-subs',
    '--skip-download',
    '--no-playlist',
    '--no-cache-dir',
    '--no-config',
  ])
    assert.ok(subtitles.includes(flag));
  assert.equal(value(subtitles, '--sub-langs'), '^zh-TW$');
  assert.equal(value(subtitles, '--convert-subs'), 'srt');
});

test('yt-dlp normalizes metadata, available tracks and size estimates', () => {
  const info = {
    title: 'Fixture',
    uploader: 'Test uploader',
    duration: 200,
    upload_date: '20261203',
    webpage_url: request.url.href,
    view_count: 40,
    language: 'ja',
    description: 'Test description',
    subtitles: { ja: [{ ext: 'vtt' }], invalid: [] },
    automatic_captions: { en: [{ ext: 'vtt' }] },
    requested_formats: [{ filesize: 200_000 }, { tbr: 4 }],
  };
  assert.deepEqual(parseYtDlpInfo(info), {
    title: 'Fixture',
    uploader: 'Test uploader',
    duration: 200,
    uploadDate: '20261203',
    webpageUrl: request.url.href,
    viewCount: 40,
    language: 'ja',
    description: 'Test description',
    subtitles: [
      { language: 'ja', kind: 'manual' },
      { language: 'en', kind: 'auto' },
    ],
  });
  assert.equal(estimatedYtDlpBytes(info, request), 300_000);
  assert.equal(
    estimatedYtDlpBytes(info, { ...request, range: { start: 90, end: 150 } }),
    90_000,
  );
});

async function fixture(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), 'yt-dlp-test-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const workspace = join(path, 'workspace');
  await mkdir(workspace);
  const binary = Buffer.from('the standalone binary');
  const digest = createHash('sha256').update(binary).digest('hex');
  const requests: string[] = [];
  let version = '2026.12.01';
  let unavailable = false;
  let corrupt = false;
  const ctx: CheckContext = {
    runtimeDir: runtimePath(workspace),
    arch: 'x64',
    platform: 'linux',
    workspace,
    credential: () => undefined,
    entry: { id: 'yt-dlp', kind: 'yt-dlp' },
    runCommand: async () =>
      assert.fail('Installer must not execute downloaded bytes'),
    fetch: async (input) => {
      const url = String(input);
      requests.push(url);
      if (unavailable) return new Response('', { status: 503 });
      if (url.endsWith('/latest')) return Response.json({ tag_name: version });
      if (url.endsWith('/SHA2-256SUMS'))
        return new Response(
          `${corrupt ? '0'.repeat(64) : digest}  yt-dlp_linux\n`,
        );
      if (url.endsWith('/yt-dlp_linux')) return new Response(binary);
      return assert.fail('Unexpected request');
    },
  };
  return {
    ctx,
    requests,
    binary,
    setRelease: (data: {
      corrupt?: boolean;
      unavailable?: boolean;
      version?: string;
    }) => {
      version = data.version ?? version;
      unavailable = data.unavailable ?? false;
      corrupt = data.corrupt ?? false;
    },
  };
}

test('yt-dlp verifies SHA-256, installs atomically, retains the previous version and preserves it on startup failure', async (t) => {
  const { ctx, requests, binary, setRelease } = await fixture(t);
  assert.equal(await installYtDlp(ctx, { upgrade: false }), '2026.12.01');
  const installed = await installedYtDlp(ctx);
  assert.ok(installed);
  assert.deepEqual(await readFile(installed.path), binary);
  requests.length = 0;
  assert.equal(await installYtDlp(ctx, { upgrade: false }), '2026.12.01');
  assert.deepEqual(requests, []);
  setRelease({ version: '2026.12.02', corrupt: true });
  assert.ok(plugin.updateOnStartup);
  await assert.rejects(
    plugin.install!(ctx, { upgrade: true }),
    /checksum did not match/u,
  );
  assert.equal(await latestKnown(ctx.runtimeDir), '2026.12.02');
  assert.equal((await installedYtDlp(ctx))?.version, '2026.12.01');
  assert.equal((await plugin.checks!(ctx))[0]?.status, 'warn');
  setRelease({ unavailable: true });
  await assert.rejects(
    plugin.install!(ctx, { upgrade: true }),
    /latest yt-dlp release/u,
  );
  assert.equal((await installedYtDlp(ctx))?.version, '2026.12.01');
  for (const version of ['2026.12.02', '2026.12.03']) {
    setRelease({ version });
    assert.equal(await plugin.install!(ctx, { upgrade: true }), version);
  }
  assert.deepEqual((await readdir(runtimePath(ctx.workspace))).sort(), [
    '2026.12.02',
    '2026.12.03',
    'latest',
  ]);
  assert.equal((await plugin.checks!(ctx))[0]?.status, 'ok');
});

test('yt-dlp declines unsupported managed targets and skips disabled installation', async (t) => {
  const { ctx, requests } = await fixture(t);
  await assert.rejects(
    installYtDlp({ ...ctx, platform: 'freebsd' }, { upgrade: true }),
    /supports Linux and macOS/u,
  );
  assert.equal(
    await plugin.install!(
      { ...ctx, entry: { ...ctx.entry, options: { enabled: false } } },
      { upgrade: true },
    ),
    undefined,
  );
  assert.deepEqual(requests, []);
});

test('yt-dlp skips oversized media before transfer and stops an oversized partial download', async (t) => {
  if (
    process.platform !== 'linux' ||
    (process.arch !== 'x64' && process.arch !== 'arm64')
  )
    return t.skip('Linux managed binary fixture');
  const { ctx } = await fixture(t);
  const version = join(runtimePath(ctx.workspace), '2026.12.01');
  await mkdir(version, { recursive: true });
  await writeFile(
    join(
      version,
      process.arch === 'x64' ? 'yt-dlp_linux' : 'yt-dlp_linux_aarch64',
    ),
    `#!${process.execPath}
    const { writeFileSync } = require('node:fs');
    if (process.argv.includes('--dump-single-json')) {
      console.log(JSON.stringify({title: 'Fixture', duration: 200, filesize: 1000, protocol: 'https'}));
    } else {
      writeFileSync('media.mp4.part', Buffer.alloc(150));
      setInterval(() => {}, 1000);
    }
  `,
    { mode: 0o700 },
  );
  const extractor = createYtDlpExtractor(ctx.runtimeDir);
  const head = await mkdtemp(join(ctx.workspace, 'info-'));
  const run = { ...context, outputDirectory: head };
  const capped = { ...request, maxBytes: 100 };
  const over = await extractor.extract(capped, run);
  assert.equal(over.issue, 'size');
  assert.deepEqual(await readdir(head), []);
  const active = AbortSignal.timeout(3000);
  const partial = await extractor.extract(
    { ...capped, range: { start: 2, end: 10 } },
    { ...run, signal: active },
  );
  assert.equal(partial.issue, 'size');
  assert.equal(partial.file, undefined);
  assert.deepEqual(await readdir(head), []);
});

test('a failed yt-dlp run keeps its exit code and stderr as the error cause', async (t) => {
  if (
    process.platform !== 'linux' ||
    (process.arch !== 'x64' && process.arch !== 'arm64')
  )
    return t.skip('Linux managed binary fixture');
  const { ctx } = await fixture(t);
  const version = join(runtimePath(ctx.workspace), '2026.12.01');
  await mkdir(version, { recursive: true });
  await writeFile(
    join(
      version,
      process.arch === 'x64' ? 'yt-dlp_linux' : 'yt-dlp_linux_aarch64',
    ),
    `#!${process.execPath}
    console.error('ERROR: [generic] Unable to download webpage: HTTP Error 503');
    process.exit(2);
  `,
    { mode: 0o700 },
  );
  const extractor = createYtDlpExtractor(ctx.runtimeDir);
  const outputDirectory = await mkdtemp(join(ctx.workspace, 'failed-'));
  await assert.rejects(
    extractor.extract(request, { ...context, outputDirectory }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'failed');
      assert.ok(error.cause instanceof Error);
      assert.equal(
        error.cause.message,
        'yt-dlp exited (2):\nERROR: [generic] Unable to download webpage: HTTP Error 503',
      );
      return true;
    },
  );
});
