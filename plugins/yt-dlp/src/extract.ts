import type {
  MediaExtractionContext,
  MediaExtractionRequest,
  MediaExtractionResult,
  MediaExtractor,
  MediaSubtitleTrack,
} from '@tsugimori/plugin-sdk';

import {
  chooseMediaSubtitle,
  MediaExtractionError,
  mediaSubtitleOrder,
} from '@tsugimori/plugin-sdk';
import { spawn } from 'node:child_process';
import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { installedYtDlp } from './install.ts';

type RunMode = 'info' | 'media' | 'subtitles';

export function ytDlpArgs(
  request: MediaExtractionRequest,
  context: MediaExtractionContext,
  mode: RunMode,
  language?: string,
) {
  const args = [
    '--no-config',
    '--no-plugin-dirs',
    '--no-playlist',
    '--no-cache-dir',
    '--no-js-runtimes',
    '--js-runtimes',
    `node:${process.execPath}`,
    '--proxy',
    context.proxyUrl,
    '--format',
    `bv*[height<=${request.maxHeight}]+ba/b[height<=${request.maxHeight}]/wv*+ba/w`,
    '--merge-output-format',
    'mp4',
    '--output',
    'media.%(ext)s',
    '--no-progress',
    '--no-mtime',
  ];
  if (context.ffmpeg) args.push('--ffmpeg-location', context.ffmpeg);
  if (context.cookieFile) args.push('--cookies', context.cookieFile);
  if (mode === 'info') args.push('--dump-single-json');
  if (mode === 'subtitles' && language) {
    const exact = language.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    args.push(
      '--write-subs',
      '--write-auto-subs',
      '--sub-langs',
      `^${exact}$`,
      '--sub-format',
      'srt/vtt/best',
      '--convert-subs',
      context.ffmpeg ? 'srt' : 'vtt',
      '--postprocessor-args',
      'SubtitlesConvertor+ffmpeg_i:-protocol_whitelist file,pipe -format_whitelist srt,webvtt,ass,ttml,mov',
      '--skip-download',
    );
  }
  if (mode === 'media') {
    args.push('--max-filesize', String(request.maxBytes));
    if (request.range) {
      args.push(
        '--download-sections',
        `*${request.range.start}-${request.range.end}`,
        '--force-keyframes-at-cuts',
      );
    }
    // HTTPS redirects and nested HTTP playlists also use the proxy environment.
    args.push(
      '--downloader-args',
      `ffmpeg_i:-protocol_whitelist http,https,tcp,tls,httpproxy,crypto -format_whitelist mov,matroska,webm,avi,mpeg,mpegts,mp3,flac,wav,ogg,aac,asf,flv,hls,dash -http_proxy ${context.proxyUrl}`,
    );
    args.push('--downloader-args', `ffmpeg_o:-fs ${request.maxBytes}`);
    args.push(
      '--postprocessor-args',
      'Merger+ffmpeg_i:-protocol_whitelist file,pipe',
    );
  }
  return [...args, '--', request.url.href];
}

type Info = Record<string, unknown>;
function string(value: unknown) {
  return typeof value === 'string' && value ? value : undefined;
}
function number(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

const languagePattern = /^[a-z\d][a-z\d_-]{0,63}$/iu;

export function parseYtDlpInfo(info: Info) {
  const tracks: MediaSubtitleTrack[] = [];
  for (const [key, kind] of [
    ['subtitles', 'manual'],
    ['automatic_captions', 'auto'],
  ] as const) {
    const map = info[key];
    if (map && typeof map === 'object' && !Array.isArray(map))
      for (const [language, formats] of Object.entries(map))
        if (
          languagePattern.test(language) &&
          Array.isArray(formats) &&
          formats.length
        )
          tracks.push({ language, kind });
  }
  const result: MediaExtractionResult = {
    title: string(info.title),
    uploader: string(info.uploader) ?? string(info.channel),
    duration: number(info.duration),
    uploadDate: string(info.upload_date),
    description: string(info.description),
    viewCount: number(info.view_count),
    webpageUrl: string(info.webpage_url),
    language:
      string(info.language) ??
      (Array.isArray(info.requested_formats)
        ? (info.requested_formats as Info[])
            .map((format) => string(format.language))
            .find(Boolean)
        : undefined),
    subtitles: tracks,
  };
  return result;
}

export function estimatedYtDlpBytes(
  info: Info,
  request: MediaExtractionRequest,
) {
  const formats =
    Array.isArray(info.requested_formats) && info.requested_formats.length
      ? (info.requested_formats as Info[])
      : [info];
  const duration = number(info.duration);
  const requestedDuration = request.range
    ? Math.max(
        0,
        Math.min(request.range.end, duration ?? Infinity) - request.range.start,
      )
    : duration;
  return formats.reduce((sum, format) => {
    const bytes = number(format.filesize) ?? number(format.filesize_approx);
    const bits = number(format.tbr) ?? number(format.abr) ?? number(format.vbr);
    if (request.range && requestedDuration !== undefined) {
      if (bytes !== undefined && duration)
        return sum + (bytes * requestedDuration) / duration;
      if (bits !== undefined) return sum + bits * 125 * requestedDuration;
    }
    return (
      sum +
      (bytes ?? (bits !== undefined && duration ? bits * 125 * duration : 0))
    );
  }, 0);
}

class DownloadLimit extends Error {}

function runYtDlp(
  path: string,
  args: string[],
  context: MediaExtractionContext,
  maxBytes?: number,
) {
  const { signal, outputDirectory, proxyUrl } = context;
  signal.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    const child = spawn(path, args, {
      cwd: outputDirectory,
      detached: true,
      env: {
        LANG: 'C.UTF-8',
        PATH: process.env.PATH,
        TMPDIR: outputDirectory,
        http_proxy: proxyUrl,
        https_proxy: proxyUrl,
        HTTP_PROXY: proxyUrl,
        HTTPS_PROXY: proxyUrl,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stop = () => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      }
    };
    let failure: Error | undefined;
    let stdout = '';
    let stderr = '';
    let measuring = false;
    const fail = (error: Error) => {
      failure ??= error;
      stop();
    };
    const monitor =
      maxBytes === undefined
        ? undefined
        : setInterval(() => {
            if (measuring) return;
            measuring = true;
            void (async () => {
              const files = (await readdir(outputDirectory)).filter(
                (name) =>
                  /^media\./u.test(name) && !/\.(?:vtt|srt)$/iu.test(name),
              );
              const sizes = await Promise.all(
                files.map((name) =>
                  stat(join(outputDirectory, name)).then(
                    ({ size }) => size,
                    () => 0,
                  ),
                ),
              );
              const inputFiles = files.map((name) =>
                /^media\.f[^.]+\./u.test(name),
              );
              const inputBytes = sizes.reduce(
                (sum, size, index) => sum + (inputFiles[index] ? size : 0),
                0,
              );
              if (
                sizes.some((size) => size > maxBytes) ||
                inputBytes > maxBytes
              )
                fail(new DownloadLimit());
            })()
              .catch(() => {})
              .finally(() => {
                measuring = false;
              });
          }, 50).unref();
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.length > 16 * 1024 ** 2)
        fail(new MediaExtractionError('failed'));
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-8192);
    });
    child.on('error', (error) => {
      failure ??= error;
    });
    child.once('close', (code) => {
      clearInterval(monitor);
      signal.removeEventListener('abort', stop);
      if (signal.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else if (
        maxBytes !== undefined &&
        /File is larger than max-filesize/iu.test(stderr + stdout)
      )
        reject(new DownloadLimit());
      else if (code === 0) resolve(stdout);
      else {
        // The end of stderr explains the exit for the task trace.
        const cause = new Error(
          `yt-dlp exited (${code})${stderr.trim() ? `:\n${stderr.trim()}` : ''}`,
        );
        reject(
          new MediaExtractionError(
            /sign in|log[ -]?in|captcha|not a bot|authentication required|HTTP Error 401/iu.test(
              stderr,
            )
              ? 'login'
              : 'failed',
            { cause },
          ),
        );
      }
    });
  });
}

const fileMimes: Readonly<Record<string, string>> = {
  '3gp': 'video/3gpp',
  aac: 'audio/aac',
  avi: 'video/x-msvideo',
  flac: 'audio/flac',
  flv: 'video/x-flv',
  m4a: 'audio/mp4',
  m4v: 'video/mp4',
  mka: 'audio/x-matroska',
  mkv: 'video/x-matroska',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  ogg: 'audio/ogg',
  ogv: 'video/ogg',
  opus: 'audio/ogg',
  ts: 'video/mp2t',
  wav: 'audio/wav',
  webm: 'video/webm',
};

export function createYtDlpExtractor(runtimeDir: string): MediaExtractor {
  return {
    name: 'yt-dlp',
    supports: (url) => url.protocol === 'https:' || url.protocol === 'http:',
    async extract(request, context) {
      const binary = await installedYtDlp({
        runtimeDir,
        platform: process.platform,
        arch: process.arch,
      });
      if (!binary) throw new MediaExtractionError('unavailable');
      const files = () => readdir(context.outputDirectory);
      const run = (mode: RunMode, language?: string) =>
        runYtDlp(
          binary.path,
          ytDlpArgs(request, context, mode, language),
          context,
          mode === 'media' ? request.maxBytes : undefined,
        );
      const info: unknown = JSON.parse(await run('info'));
      if (
        !info ||
        typeof info !== 'object' ||
        Array.isArray(info) ||
        ('_type' in info && info._type === 'playlist')
      )
        throw new MediaExtractionError('no-media');
      const result = parseYtDlpInfo(info as Info);
      const selected = chooseMediaSubtitle(
        result.subtitles ?? [],
        mediaSubtitleOrder(request.subtitles, result.language),
        !request.subtitles?.length,
      );
      if (selected) {
        try {
          await run('subtitles', selected.language);
        } catch {
          context.signal.throwIfAborted();
        }
        selected.path = (await files()).find(
          (name) =>
            name === `media.${selected.language}.srt` ||
            name === `media.${selected.language}.vtt`,
        );
      }
      if (!request.download) return result;
      if (estimatedYtDlpBytes(info as Info, request) > request.maxBytes)
        return { ...result, issue: 'size' };
      if (request.range && !context.ffmpeg)
        return { ...result, issue: 'ffmpeg' };
      const data = info as Info;
      const formats = Array.isArray(data.requested_formats)
        ? (data.requested_formats as Info[])
        : [data];
      if (
        formats.some(
          ({ protocol }) =>
            typeof protocol !== 'string' ||
            !/^(?:https?|m3u8(?:_native)?|http_dash_segments)$/u.test(protocol),
        )
      )
        throw new MediaExtractionError('failed');
      try {
        await run('media');
      } catch (error) {
        context.signal.throwIfAborted();
        if (error instanceof DownloadLimit) {
          await Promise.all(
            (await files())
              .filter(
                (path) => path.startsWith('media.') && path !== selected?.path,
              )
              .map((path) =>
                rm(join(context.outputDirectory, path), { force: true }),
              ),
          );
          return { ...result, issue: 'size' };
        }
        throw error;
      }
      const path = (await files()).find((name) =>
        /^media\.(?!part$|ytdl$|srt$|vtt$)[a-z\d]{1,12}$/iu.test(name),
      );
      if (!path) throw new MediaExtractionError('failed');
      const { size } = await stat(join(context.outputDirectory, path));
      if (
        size > request.maxBytes ||
        (request.range && size === request.maxBytes)
      ) {
        await rm(join(context.outputDirectory, path), { force: true });
        return { ...result, issue: 'size' };
      }
      const mime = fileMimes[path.slice(6)] ?? 'application/octet-stream';
      return {
        ...result,
        file: {
          path,
          mime:
            data.vcodec === 'none' && mime === 'video/webm'
              ? 'audio/webm'
              : mime,
          duration: request.range
            ? Math.max(
                0,
                Math.min(request.range.end, result.duration ?? Infinity) -
                  request.range.start,
              )
            : result.duration,
        },
      };
    },
  };
}
