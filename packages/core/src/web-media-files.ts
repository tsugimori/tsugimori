import type { MediaRange } from '@tsugimori/plugin-sdk';

import { ToolFailure } from '@tsugimori/plugin-sdk';
import { spawn } from 'node:child_process';
import { open, rm, stat } from 'node:fs/promises';

import type { PublicWebNetwork } from './public-web.ts';
import type { DownloadHeaders } from './web-download.ts';

import { downloadMime, requestWebDownload } from './web-download.ts';

const localFormats =
  'mov,matroska,webm,avi,mpeg,mpegts,mp3,flac,wav,ogg,aac,asf,flv';
const localInput = [
  '-protocol_whitelist',
  'file,pipe',
  '-format_whitelist',
  localFormats,
  '-threads',
  '1',
  '-max_pixels',
  '50000000',
];

export class MediaSizeLimit extends ToolFailure {}

export async function downloadMedia(
  url: URL,
  path: string,
  maxBytes: number,
  signal: AbortSignal,
  options: { headers?: DownloadHeaders; io?: PublicWebNetwork } = {},
) {
  let pending: Promise<{ mime: string; size: number }> | undefined;
  let created = false;
  let complete = false;
  try {
    const result = await requestWebDownload(
      url,
      signal,
      (response, _final, status) =>
        (pending = (async () => {
          if (status < 200 || status >= 300 || status === 206)
            throw new Error('Media request did not return a complete file');
          if (Number(response.headers['content-length']) > maxBytes)
            throw new MediaSizeLimit();
          const type = response.headers['content-type'];
          if (
            type &&
            /^(?:text\/html|application\/(?:xhtml\+xml|json))/iu.test(type)
          )
            throw new Error('Media request returned a page');
          const file = await open(path, 'wx', 0o600);
          created = true;
          let size = 0;
          let header = Buffer.alloc(0);
          const stop = () => response.destroy();
          signal.addEventListener('abort', stop, { once: true });
          try {
            signal.throwIfAborted();
            for await (const chunk of response) {
              signal.throwIfAborted();
              size += chunk.byteLength;
              if (size > maxBytes) throw new MediaSizeLimit();
              if (header.length < 128)
                header = Buffer.concat([
                  header,
                  chunk.subarray(0, 128 - header.length),
                ]);
              await file.writeFile(chunk, { signal });
            }
          } finally {
            signal.removeEventListener('abort', stop);
            await file.close();
          }
          if (!size) throw new Error('Empty media response');
          return { mime: downloadMime(header, type), size };
        })()),
      { ...options, timeoutMs: 2_147_483_647 },
    );
    complete = true;
    return result;
  } finally {
    await pending?.catch(() => {});
    if (created && !complete) await rm(path, { force: true });
  }
}

function runFfmpeg(
  command: string,
  args: string[],
  signal: AbortSignal,
  proxy?: string,
) {
  signal.throwIfAborted();
  return new Promise<{
    code: number | null;
    diagnostics: string;
    output: Buffer;
  }>((resolve, reject) => {
    const child = spawn(command, ['-hide_banner', '-nostdin', ...args], {
      env: proxy ? { http_proxy: proxy } : {},
      stdio: ['ignore', 'pipe', 'pipe'],
      killSignal: 'SIGKILL',
      signal,
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let diagnostics = '';
    let failure: Error | undefined;
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= 2 * 1024 ** 2) chunks.push(chunk);
      else {
        failure ??= new Error('Frame exceeds the output limit');
        child.kill('SIGKILL');
      }
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (diagnostics.length < 64_000)
        diagnostics += chunk.slice(0, 64_000 - diagnostics.length);
    });
    child.on('error', (error) => {
      failure ??= error;
    });
    child.once('close', (code) => {
      if (signal.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else resolve({ code, output: Buffer.concat(chunks), diagnostics });
    });
  });
}

export async function clipMedia(
  command: string,
  url: URL,
  path: string,
  range: MediaRange | undefined,
  maxBytes: number,
  proxy: string,
  signal: AbortSignal,
) {
  const { code } = await runFfmpeg(
    command,
    [
      '-loglevel',
      'error',
      '-protocol_whitelist',
      'http,https,tcp,tls,httpproxy,crypto',
      '-format_whitelist',
      localFormats + ',hls,dash',
      '-http_proxy',
      proxy,
      ...(range ? ['-ss', String(range.start)] : []),
      '-i',
      url.href,
      ...(range ? ['-t', String(range.end - range.start)] : []),
      '-map',
      '0:v:0?',
      '-map',
      '0:a:0?',
      ...(range
        ? ['-c:v', 'mpeg4', '-q:v', '5', '-c:a', 'aac', '-threads', '1']
        : ['-c', 'copy']),
      '-fs',
      String(maxBytes),
      '-n',
      path,
    ],
    signal,
    proxy,
  );
  const info = await stat(path).catch(() => undefined);
  if (info && info.size >= maxBytes) throw new MediaSizeLimit();
  if (code !== 0 || !info?.size)
    throw new Error('Could not download this media with ffmpeg');
}

export function frameTimestamps(duration: number) {
  const count = Math.max(1, Math.min(12, Math.ceil(duration)));
  return Array.from(
    { length: count },
    (_, index) => (duration * (index + 0.5)) / count,
  );
}

export async function inspectMedia(
  command: string,
  path: string,
  signal: AbortSignal,
) {
  const { diagnostics } = await runFfmpeg(
    command,
    [...localInput, '-i', path],
    signal,
  );
  const match = /Duration:\s+(\d+):(\d+):(\d+(?:\.\d+)?)/u.exec(diagnostics);
  const duration = match
    ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
    : undefined;
  return {
    duration,
    video: /Stream #.*Video:(?!.*\(attached pic\))/u.test(diagnostics),
    audio: /Stream #.*Audio:/u.test(diagnostics),
  };
}

export async function sampleMediaFrames(
  command: string,
  path: string,
  duration: number,
  signal: AbortSignal,
  edge = 512,
  maxPixels = edge ** 2,
) {
  const frames = [];
  const factor = `min(1,min(${edge}/max(iw,ih),sqrt(${maxPixels}/(iw*ih))))`;
  for (const timestamp of frameTimestamps(duration)) {
    const { code, output } = await runFfmpeg(
      command,
      [
        '-loglevel',
        'error',
        '-filter_threads',
        '1',
        '-ss',
        timestamp.toFixed(3),
        ...localInput,
        '-i',
        path,
        '-map',
        '0:V:0',
        '-an',
        '-frames:v',
        '1',
        '-vf',
        `scale=w='max(1,floor(iw*${factor}))':h='max(1,floor(ih*${factor}))'`,
        '-threads',
        '1',
        '-c:v',
        'mjpeg',
        '-q:v',
        '4',
        '-f',
        'image2pipe',
        'pipe:1',
      ],
      signal,
    );
    if (code === 0 && output.length)
      frames.push({ timestamp, data: output, mime: 'image/jpeg' as const });
  }
  return frames;
}
