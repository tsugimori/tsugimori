import type { PublicWebNetwork } from '@tsugimori/egress';
import type { ImageLimits, MediaRange } from '@tsugimori/plugin-sdk';

import { ToolFailure } from '@tsugimori/plugin-sdk';
import { spawn } from 'node:child_process';
import { open, rm, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';

import type { DownloadHeaders } from './web-download.ts';

import { downloadMime, requestWebDownload } from './web-download.ts';
import { mediaTimestamp } from './web-media-subtitles.ts';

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

const framesPerSheet = 12;
const maxSheetFrames = 4 * framesPerSheet;
const cellEdge = 384;

export type MediaFrameLayout = 'sheet' | 'single';

export interface MediaFrameOptions {
  count?: number;
  every?: number;
  mode?: 'even' | 'interval' | 'scene';
  threshold?: number;
}

interface SampledMediaFrame {
  data: Buffer;
  timestamp: number;
}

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
  options: {
    input?: Buffer;
    onLine?: (line: string) => void;
    proxy?: string;
  } = {},
) {
  const { input, onLine, proxy } = options;
  signal.throwIfAborted();
  return new Promise<{
    code: number | null;
    diagnostics: string;
    output: Buffer;
  }>((resolve, reject) => {
    const child = spawn(command, ['-hide_banner', '-nostdin', ...args], {
      env: proxy ? { http_proxy: proxy } : {},
      stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      killSignal: 'SIGKILL',
      signal,
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let diagnostics = '';
    let failure: Error | undefined;
    if (onLine) createInterface({ input: child.stdout! }).on('line', onLine);
    else
      child.stdout!.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes <= (input ? 8 : 2) * 1024 ** 2) chunks.push(chunk);
        else {
          failure ??= new Error('Frame exceeds the output limit');
          child.kill('SIGKILL');
        }
      });
    // ffmpeg can close the pipe early when a filter is unavailable.
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
    child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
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
    { proxy },
  );
  const info = await stat(path).catch(() => undefined);
  if (info && info.size >= maxBytes) throw new MediaSizeLimit();
  if (code !== 0 || !info?.size)
    throw new Error('Could not download this media with ffmpeg');
}

function frameTimestamps(duration: number, count: number) {
  return Array.from(
    { length: count },
    (_, index) => (duration * (index + 0.5)) / count,
  );
}

function intervalFrames(duration: number, every: number, cap: number) {
  const widened = duration / every > cap;
  const interval = widened ? duration / cap : every;
  const count = widened ? cap : Math.max(1, Math.ceil(duration / every));
  return {
    timestamps: Array.from({ length: count }, (_, index) => index * interval),
    selection: {
      mode: 'interval' as const,
      every: interval,
      ...(widened && {
        hint: 'Interval widened to fit the frame cap. You can narrow `range` for denser frames.',
      }),
    },
  };
}

async function sceneFrames(
  command: string,
  path: string,
  duration: number,
  threshold: number,
  cap: number,
  signal: AbortSignal,
) {
  const strongest: { score: number; timestamp: number }[] = [];
  let timestamp = NaN;
  const { code } = await runFfmpeg(
    command,
    [
      '-loglevel',
      'error',
      '-filter_threads',
      '1',
      ...localInput,
      ...(duration ? ['-t', duration.toFixed(6)] : []),
      '-i',
      path,
      '-map',
      '0:V:0',
      '-an',
      '-vf',
      `settb=AVTB,select='gt(scene,${threshold})',metadata=mode=print:key=lavfi.scene_score:file=-`,
      '-f',
      'null',
      '-',
    ],
    signal,
    {
      onLine(line) {
        // AVTB gives integer microseconds, even when pts_time is rounded.
        const pts = /^frame:.*?\bpts:\s*(-?\d+)\b/u.exec(line);
        if (line.startsWith('frame:'))
          timestamp = pts ? Number(pts[1]) / 1e6 : NaN;
        if (!(timestamp > 0) || (duration && timestamp >= duration)) return;
        const score = /^lavfi\.scene_score=(\d+(?:\.\d+)?)$/u.exec(line);
        if (!score) return;
        const value = Number(score[1]);
        if (strongest.length === cap - 1 && value <= strongest.at(-1)!.score)
          return;
        strongest.push({ timestamp, score: value });
        strongest.sort((a, b) => b.score - a.score);
        if (strongest.length === cap) strongest.pop();
      },
    },
  );
  if (code !== 0) throw new Error('Could not detect scene changes');
  const timestamps = [0, ...strongest.map((frame) => frame.timestamp)];
  const before = timestamps.length;
  if (duration && before < 4) {
    for (const time of [
      ...frameTimestamps(duration, 4 - before),
      ...frameTimestamps(duration, 4),
    ]) {
      if (!timestamps.includes(time)) timestamps.push(time);
      if (timestamps.length === 4) break;
    }
  }
  return {
    timestamps: timestamps.sort((a, b) => a - b),
    selection: {
      mode: 'scene' as const,
      threshold,
      ...(timestamps.length > before && {
        note: 'Added evenly spaced frames because fewer than four scene frames were found.',
      }),
    },
  };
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
  signal: AbortSignal,
  {
    duration,
    frames: { mode = 'even', count, every, threshold = 0.3 } = {},
    imageLimits,
    layout,
    offset,
  }: {
    duration: number;
    frames?: MediaFrameOptions;
    imageLimits?: ImageLimits;
    layout: MediaFrameLayout;
    offset: number;
  },
) {
  const cap = layout === 'single' ? framesPerSheet : maxSheetFrames;
  const defaultSingle =
    layout === 'single' && mode === 'even' && count === undefined;
  const evenCount = defaultSingle
    ? Math.min(framesPerSheet, Math.max(1, Math.ceil(duration)))
    : Math.min(cap, count ?? framesPerSheet);
  const { selection, timestamps } =
    mode === 'scene'
      ? await sceneFrames(command, path, duration, threshold, cap, signal)
      : mode === 'interval'
        ? intervalFrames(duration, every!, cap)
        : {
            selection: { mode },
            timestamps: frameTimestamps(duration, duration ? evenCount : 1),
          };
  const edge = Math.min(512, imageLimits?.maxEdge ?? 512);
  const maxPixels = imageLimits?.maxPixels ?? edge ** 2;
  const factor = `min(1,min(${edge}/max(iw,ih),sqrt(${maxPixels}/(iw*ih))))`;
  const filter =
    layout === 'single'
      ? `scale=w='max(1,floor(iw*${factor}))':h='max(1,floor(ih*${factor}))'`
      : `scale=w='max(1,floor(${cellEdge}*min(1,dar)))':h='max(1,floor(${cellEdge}*min(1,1/dar)))',` +
        `format=yuvj444p,pad=${cellEdge}:${cellEdge}:(ow-iw)/2:(oh-ih)/2,setsar=1`;

  const extract = async (seek: number) => {
    const { code, output } = await runFfmpeg(
      command,
      [
        '-loglevel',
        'error',
        '-filter_threads',
        '1',
        '-ss',
        seek.toFixed(defaultSingle ? 3 : 6),
        ...localInput,
        '-i',
        path,
        '-map',
        '0:V:0',
        '-an',
        '-frames:v',
        '1',
        '-vf',
        filter,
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
    if (code === 0) return output;
  };
  const frames: SampledMediaFrame[] = [];
  for (const time of timestamps) {
    // Seek just before a detected cut to avoid rounding past its frame.
    const seek = mode === 'scene' ? Math.max(0, time - 1e-6) : time;
    let data = await extract(seek);
    // A sample can land in the final frame's display time after its PTS.
    if (!defaultSingle)
      for (let back = 1 / 30; data?.length === 0 && seek > 0; back *= 2) {
        const earlier = Math.max(0, seek - back);
        data = await extract(earlier);
        if (!earlier) break;
      }
    if (
      data?.length &&
      (layout === 'sheet' || data.length <= (imageLimits?.maxBytes ?? Infinity))
    )
      frames.push({ timestamp: Number((time + offset).toFixed(3)), data });
  }
  return { frames, selection };
}

function sheetTimestamp(seconds: number, long: boolean) {
  if (long)
    return `${Math.floor(seconds / 3600)}:${mediaTimestamp(seconds % 3600)}`;
  const tenths = Math.round(seconds * 10);
  return `${mediaTimestamp(Math.floor(tenths / 10))}.${tenths % 10}`;
}

export async function composeMediaSheets(
  command: string,
  frames: readonly SampledMediaFrame[],
  duration: number,
  signal: AbortSignal,
  limits?: ImageLimits,
) {
  const columns = 4;
  const long = Math.max(duration, frames.at(-1)?.timestamp ?? 0) >= 3600;
  const sheets = [];
  let burnLabels = true;
  for (let start = 0; start < frames.length; start += framesPerSheet) {
    const group = frames.slice(start, start + framesPerSheet);
    const labels = group.map(({ timestamp }) =>
      sheetTimestamp(timestamp, long),
    );
    const input = Buffer.concat(group.map(({ data }) => data));
    const rows = Math.ceil(group.length / columns);
    let edge = Math.floor(
      Math.min(
        cellEdge,
        (limits?.maxEdge ?? Infinity) / columns,
        Math.sqrt((limits?.maxPixels ?? Infinity) / (columns * rows)),
      ),
    );
    const render = async (labelled: boolean) => {
      const filters = [
        `scale=${edge}:${edge},format=yuvj444p,setsar=1`,
        `tile=${columns}x${rows}:nb_frames=${group.length}`,
      ];
      if (labelled) {
        const inset = Math.min(7, Math.floor(edge / 20));
        for (const [i, label] of labels.entries()) {
          const size = Math.max(
            1,
            Math.min(20, Math.floor((edge - 2 * inset) / label.length)),
          );
          filters.push(
            `drawtext=text='${label.replaceAll(':', '\\:')}':` +
              `x=${(i % columns) * edge + inset}:y=${Math.floor(i / columns) * edge + inset}:` +
              `fontsize=${size}:fontcolor=white:box=1:boxcolor=black@0.8:boxborderw=${Math.floor(inset / 2)}`,
          );
        }
      }
      return runFfmpeg(
        command,
        [
          '-loglevel',
          'error',
          '-filter_threads',
          '1',
          '-protocol_whitelist',
          'pipe',
          '-f',
          'image2pipe',
          '-c:v',
          'mjpeg',
          '-threads',
          '1',
          '-i',
          'pipe:0',
          '-vf',
          filters.join(','),
          '-frames:v',
          '1',
          '-c:v',
          'mjpeg',
          '-q:v',
          '4',
          '-threads',
          '1',
          '-f',
          'image2pipe',
          'pipe:1',
        ],
        signal,
        { input },
      );
    };
    for (;;) {
      if (edge < 1)
        throw new Error('Image limits are too small for a contact sheet');
      let result = await render(burnLabels);
      if (result.code !== 0 && burnLabels) {
        result = await render(false);
        if (result.code === 0) burnLabels = false;
      }
      if (result.code !== 0 || !result.output.length)
        throw new Error('Could not compose a contact sheet');
      const maxBytes = limits?.maxBytes ?? Infinity;
      if (result.output.length <= maxBytes) {
        sheets.push({
          label: `Sheet ${sheets.length + 1}: ${labels[0]}–${labels.at(-1)}`,
          frames: group.map(({ timestamp }) => timestamp),
          data: result.output,
        });
        break;
      }
      if (edge === 1)
        throw new Error('Byte limit is too small for a contact sheet');
      edge = Math.max(
        1,
        Math.floor(
          edge * Math.min(0.9, Math.sqrt(maxBytes / result.output.length)),
        ),
      );
    }
  }
  return {
    sheets,
    ...(!burnLabels && {
      note: 'Timestamp labels are shown in the result text because ffmpeg drawtext or its font is unavailable.',
    }),
  };
}
