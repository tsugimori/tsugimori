import type { PublicWebNetwork } from '@tsugimori/egress';

import { removeTemporaryFiles } from '@tsugimori/egress/download-file';
import { maxDownloadBytes } from '@tsugimori/egress/web-download';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import { connectWebSocket } from '../../egress/test/fixtures/public-web.ts';
import { webDownloadTool } from '../src/web-download.ts';

const context = {
  chat: { adapterId: 'fake', chatId: 'one' },
  principal: { adapterId: 'fake', userId: 'user' },
  taskId: 'task-one',
  signal: new AbortController().signal,
};
const url = 'https://public.example.test/start';
const address = '93.184.216.34';
const png = Buffer.from('89504e470d0a1a0a', 'hex');

function response(
  chunks: Uint8Array[],
  headers: Record<string, string> = {},
  statusCode = 200,
) {
  return Object.assign(Readable.from(chunks), { headers, statusCode });
}

test('web.download follows guarded redirects, sends CDN headers and writes a private temporary file', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'tsugimori-download-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const temporaryFiles = new Set<string>();
  const visited: string[] = [];
  const final = 'https://cdn.example.test/image.jpg?signature=secret';
  const records: { status?: number; url: string }[] = [];
  const tool = webDownloadTool({
    workdir: async () => directory,
    task: { signal: context.signal, temporaryFiles },
    io: {
      connect: connectWebSocket,
      resolve: async () => [address],
      async request(target, { remoteAddress }, { accept, headers }) {
        visited.push(target.href);
        assert.equal(remoteAddress, address);
        assert.equal(accept, '*/*');
        assert.match(headers!['User-Agent']!, /Chrome\/[1-9]\d*/);
        assert.equal(headers!['Accept-Language'], 'zh-TW,zh;q=0.9,en;q=0.8');
        assert.equal(headers!.Referer, target.origin);
        return target.href === url
          ? response([], { location: final }, 302)
          : response([png], { 'content-type': 'image/jpeg' });
      },
    },
    observe: (data) => records.push(data),
  });
  const { path, ...metadata } = (await tool.run({ url }, context)) as {
    path: string;
  };
  assert.deepEqual(visited, [url, final]);
  assert.match(path, /\/download-[\da-f-]+\.png$/);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(await readFile(path), png);
  assert.deepEqual(metadata, {
    mime: 'image/png',
    note: 'The image could not be shown to this model.',
    size: png.length,
    url: final,
    source: 'network',
  });
  assert.deepEqual([...temporaryFiles], [path]);
  assert.equal(records.length, 1);
  assert.equal(records[0]!.status, 200);
  assert.equal(records[0]!.url, 'https://cdn.example.test/image.jpg');
  await removeTemporaryFiles(temporaryFiles, (error) => {
    throw error;
  });
  assert.equal(temporaryFiles.size, 0);
  await assert.rejects(stat(path), { code: 'ENOENT' });
});

test('web.download requires an active task before requesting a file', async () => {
  const tool = webDownloadTool({
    workdir: async () => assert.fail('No chat workdir should be opened'),
    io: {
      connect: () => assert.fail('No network request should be made'),
      resolve: async () => assert.fail('No network request should be made'),
      request: async () => assert.fail('No network request should be made'),
    },
  });
  await assert.rejects(tool.run({ url }, context), {
    message: 'Temporary downloads require an active chat task',
  });
});

test('web.download rejects non-HTTP schemes, private IPs and redirects to private addresses', async () => {
  let requests = 0;
  const io: PublicWebNetwork = {
    connect: connectWebSocket,
    resolve: async (host) =>
      host === 'private.example.test' ? [address, '192.168.0.1'] : [address],
    async request() {
      requests++;
      return response([], { location: 'https://private.example.test/' }, 302);
    },
  };
  const tool = webDownloadTool({
    io,
    task: { signal: context.signal, temporaryFiles: new Set() },
    workdir: async () => assert.fail('A blocked URL must not create a file'),
  });
  for (const url of ['file:///etc/hostname', 'ftp://public.example.test/file'])
    await assert.rejects(tool.run({ url }, context), /HTTP or HTTPS/);
  await assert.rejects(
    tool.run({ url: 'http://127.0.0.1/' }, context),
    /blocked address/,
  );
  assert.equal(requests, 0);
  await assert.rejects(tool.run({ url }, context), /blocked address/);
  assert.equal(requests, 1);
});

test('web.download stops oversized responses with or without Content-Length', async () => {
  const body = response([
    ...Array<Buffer>(50).fill(Buffer.alloc(maxDownloadBytes / 50)),
    Buffer.from('over the limit'),
  ]);
  const declared = response([], {
    'content-length': String(maxDownloadBytes + 1),
  });
  const temporaryFiles = new Set<string>();
  for (const reply of [declared, body]) {
    const tool = webDownloadTool({
      io: {
        connect: connectWebSocket,
        resolve: async () => [address],
        request: async () => reply,
      },
      task: { signal: context.signal, temporaryFiles },
      workdir: async () =>
        assert.fail('Oversized responses must not be written'),
    });
    await assert.rejects(tool.run({ url }, context), /50 MB limit/);
    assert.ok(reply.destroyed);
  }
  assert.equal(temporaryFiles.size, 0);
});

test('web.download uses magic numbers, response MIME and safe URL extensions', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'tsugimori-download-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const examples = [
    [Buffer.from('000000186674797069736f6d', 'hex'), '', 'video/mp4', '.mp4'],
    [
      Buffer.concat([Buffer.from('1a45dfa3', 'hex'), Buffer.from('webm')]),
      '',
      'video/webm',
      '.webm',
    ],
    [Buffer.from('OggS'), '', 'audio/ogg', '.ogg'],
    [Buffer.from('ID3'), '', 'audio/mpeg', '.mp3'],
    [Buffer.from('%PDF-1.6'), 'text/plain', 'application/pdf', '.pdf'],
    [
      Buffer.from('binary'),
      'application/x-custom; charset=binary',
      'application/x-custom',
      '.abc',
    ],
  ] as const;
  for (const [bytes, header, mime, extension] of examples) {
    const tool = webDownloadTool({
      io: {
        connect: connectWebSocket,
        resolve: async () => [address],
        request: async () => response([bytes], { 'content-type': header }),
      },
      task: { signal: context.signal, temporaryFiles: new Set() },
      workdir: async () => directory,
    });
    const file = (await tool.run({ url: url + '%2eABC' }, context)) as {
      mime: string;
      path: string;
    };
    assert.equal(file.mime, mime);
    assert.ok(file.path.endsWith(extension));
  }
});

test('web.download cancelled while its directory is created ends after it, without writing a file', async () => {
  const created = Promise.withResolvers<string>();
  const opened = Promise.withResolvers<void>();
  const cancelled = new AbortController();
  const temporaryFiles = new Set<string>();
  const tool = webDownloadTool({
    io: {
      connect: connectWebSocket,
      resolve: async () => [address],
      request: async () => response([png], { 'content-type': 'image/png' }),
    },
    task: { signal: cancelled.signal, temporaryFiles },
    workdir: () => {
      opened.resolve();
      return created.promise;
    },
  });
  let done = false;
  const run = tool.run({ url }, context).finally(() => {
    done = true;
  });
  await opened.promise;
  cancelled.abort();
  for (let turn = 0; turn < 10; turn += 1)
    await new Promise((resolve) => setImmediate(resolve));
  assert.equal(done, false);
  created.resolve('/nonexistent-tsugimori-download');
  await assert.rejects(run);
  assert.equal(temporaryFiles.size, 0);
});

test('web.download notes in the workspace locale that host ffmpeg is missing for an image', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'tsugimori-download-test-'));
  const path = process.env.PATH;
  process.env.PATH = directory;
  t.after(async () => {
    process.env.PATH = path;
    await rm(directory, { recursive: true, force: true });
  });
  for (const [locale, note] of [
    [
      'en',
      'The downloaded image was not converted for this model because host ffmpeg is missing.',
    ],
    ['zh-TW', '主機缺 ffmpeg，下載的圖片未轉換給這個模型。'],
  ] as const) {
    const errors: unknown[] = [];
    const tool = webDownloadTool({
      imageLimits: { maxBytes: 1024, maxEdge: 64 },
      locale,
      workdir: async () => directory,
      task: { signal: context.signal, temporaryFiles: new Set() },
      io: {
        connect: connectWebSocket,
        resolve: async () => [address],
        request: async () => response([png], { 'content-type': 'image/png' }),
      },
      observe: ({ error }) => errors.push(error),
    });
    const result = (await tool.run({ url }, context)) as { note?: string };
    assert.equal(result.note, note);
    assert.match(String(errors[0]), /Host ffmpeg is missing from PATH/);
  }
});
