import type { DownloadHeaders } from '@tsugimori/egress/web-download';
import type {
  MediaExtractionResult,
  MediaExtractor,
  MediaRange,
} from '@tsugimori/plugin-sdk';
import type { BrowserContext, Page, Response } from 'playwright-core';

import {
  resolvePublicWebAddresses,
  siteFor,
  startEgressProxy,
} from '@tsugimori/egress';
import { safeExtension } from '@tsugimori/egress/download-file';
import {
  clipMedia,
  downloadMedia,
  MediaSizeLimit,
} from '@tsugimori/egress/web-media-files';
import {
  chooseMediaSubtitle,
  MediaExtractionError,
  mediaSubtitleOrder,
  untilAborted,
} from '@tsugimori/plugin-sdk';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type { BrowseTask } from './web-browse.ts';

import {
  browserPageKind,
  routeBrowserRead,
  routeBrowserSocket,
} from './browser-network.ts';
import { anonymousBrowserProfile } from './browser-profile.ts';

interface Candidate {
  direct?: boolean;
  mime?: string;
  size?: number;
  url: string;
}

interface PageMedia {
  duration?: number;
  jsonLd: string[];
  language: string;
  login: boolean;
  openGraph: [string, string][];
  sources: Candidate[];
  title: string;
  tracks: { language: string; url: string }[];
  url: string;
}

function pageMediaSnapshot(): PageMedia {
  const elements = [
    ...document.querySelectorAll<HTMLMediaElement>('video,audio'),
  ].slice(0, 30);
  const sources = elements.flatMap((media) => {
    const kind = media.tagName.toLowerCase();
    return [
      ...[media.currentSrc, media.getAttribute('src')].flatMap((url) =>
        url ? [{ url }] : [],
      ),
      ...[...media.querySelectorAll('source[src]')]
        .slice(0, 15)
        .map((source) => ({
          url: source.getAttribute('src')!,
          mime: source.getAttribute('type') ?? undefined,
        })),
    ].map((candidate) => ({
      ...candidate,
      mime:
        'mime' in candidate && typeof candidate.mime === 'string'
          ? candidate.mime
          : kind + '/',
    }));
  });
  const tracks = elements.flatMap((media) =>
    [...media.querySelectorAll('track[src][srclang]')]
      .slice(0, 30)
      .filter((track) =>
        /^(?:captions|subtitles)$/iu.test(
          track.getAttribute('kind') ?? 'subtitles',
        ),
      )
      .map((track) => ({
        language: track.getAttribute('srclang')!,
        url: track.getAttribute('src')!,
      })),
  );
  return {
    url: document.URL,
    title: document.title,
    language: document.documentElement.lang,
    duration: elements.find(
      ({ duration }) => Number.isFinite(duration) && duration > 0,
    )?.duration,
    login:
      !!document.querySelector('input[type=password]') ||
      /\b(?:sign in|log[ -]?in|captcha|verify you are human|not a bot|just a moment)\b|登入|登录|ログイン|로그인/iu.test(
        document.title,
      ),
    openGraph: [
      ...document.querySelectorAll(
        'meta[property][content],meta[name][content]',
      ),
    ]
      .slice(0, 180)
      .map((tag) => [
        tag.getAttribute('property') ?? tag.getAttribute('name')!,
        tag.getAttribute('content')!,
      ]),
    jsonLd: [...document.querySelectorAll('script[type="application/ld+json"]')]
      .slice(0, 20)
      .map((script) => (script.textContent ?? '').slice(0, 250_000)),
    sources,
    tracks,
  };
}

function string(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function duration(value: unknown) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0)
    return value;
  if (typeof value !== 'string') return;
  const match =
    /^P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/iu.exec(value);
  if (match)
    return (
      Number(match[1] ?? 0) * 86400 +
      Number(match[2] ?? 0) * 3600 +
      Number(match[3] ?? 0) * 60 +
      Number(match[4] ?? 0)
    );
}

function* mediaObjects(
  value: unknown,
  depth = 0,
): Generator<Record<string, unknown>> {
  if (!value || typeof value !== 'object' || depth > 20) return;
  if (Array.isArray(value)) {
    for (const item of value) yield* mediaObjects(item, depth + 1);
    return;
  }
  const item = value as Record<string, unknown>;
  const types = Array.isArray(item['@type'])
    ? (item['@type'] as unknown[])
    : [item['@type']];
  if (
    types.some(
      (type) =>
        typeof type === 'string' &&
        /(?:^|\/)(?:Video|Audio)Object$/u.test(type),
    )
  )
    yield item;
  for (const nested of Object.values(item))
    yield* mediaObjects(nested, depth + 1);
}

function httpUrl(source: string, base: string) {
  const url = URL.parse(source, base);
  if (
    (url?.protocol === 'http:' || url?.protocol === 'https:') &&
    !url.username &&
    !url.password
  ) {
    url.hash = '';
    return url;
  }
}

function stream(candidate: Candidate) {
  return (
    /\.(?:m3u8|mpd)(?:$|[?#])/iu.test(candidate.url) ||
    /mpegurl|dash\+xml/iu.test(candidate.mime ?? '')
  );
}

function mediaMime(value: string | undefined) {
  return /^(?:video|audio)\/[^/\s]+/iu.test(value ?? '');
}

const directExtension =
  /\.(?:mp4|webm|m4[av]|mov|ogg|og[av]|mp3|wav|flac|aac|mkv|ts|avi|opus)(?:$|[?#])/iu;

export function browserMedia(page: PageMedia, network: readonly Candidate[]) {
  const meta = new Map<string, string>();
  for (const [key, value] of page.openGraph)
    if (!meta.has(key)) meta.set(key, value);
  const candidates = new Map<string, Candidate>();
  const add = (candidate: Candidate) => {
    const url = candidate.url.trim() && httpUrl(candidate.url, page.url)?.href;
    if (!url) return;
    const existing = candidates.get(url);
    candidates.set(url, {
      url,
      direct: candidate.direct || existing?.direct,
      mime: candidate.mime ?? existing?.mime,
      size: candidate.size ?? existing?.size,
    });
  };
  const result: MediaExtractionResult = {
    title: meta.get('og:title') || page.title,
    description: meta.get('og:description') ?? meta.get('description'),
    duration: page.duration,
    webpageUrl: page.url,
    language: page.language || meta.get('og:locale')?.replaceAll('_', '-'),
  };
  let declared = false;
  for (const json of page.jsonLd) {
    let data: unknown;
    try {
      data = JSON.parse(json);
    } catch {
      continue;
    }
    for (const item of mediaObjects(data)) {
      const author = Array.isArray(item.author)
        ? (item.author[0] as unknown)
        : item.author;
      if (!declared) {
        result.author =
          typeof author === 'object' && author !== null && 'name' in author
            ? string(author.name)
            : string(author);
        result.title = string(item.name) ?? result.title;
        result.description = string(item.description) ?? result.description;
        result.duration = duration(item.duration) ?? result.duration;
        result.uploadDate = string(item.uploadDate);
        result.language = string(item.inLanguage) ?? result.language;
      }
      declared = true;
      if (typeof item.contentUrl === 'string')
        add({ url: item.contentUrl, direct: true });
      if (typeof item.embedUrl === 'string') add({ url: item.embedUrl });
    }
  }
  for (const [key, url] of page.openGraph) {
    const match = /^og:(video|audio)(?::(?:url|secure_url))?$/u.exec(key);
    if (match) add({ url, mime: meta.get(`og:${match[1]}:type`) });
  }
  for (const source of page.sources) add({ ...source, direct: true });
  for (const source of network) add(source);
  if (directExtension.test(page.url) || stream({ url: page.url }))
    add({ url: page.url });
  const rank = (candidate: Candidate) =>
    stream(candidate)
      ? 1
      : directExtension.test(candidate.url) || mediaMime(candidate.mime)
        ? 3
        : candidate.direct
          ? 2
          : 0;
  return {
    candidates: [...candidates.values()].sort((a, b) => rank(b) - rank(a)),
    declared,
    result,
    tracks: page.tracks.flatMap(({ url, language }) => {
      const target = httpUrl(url, page.url);
      return target && /^[a-z\d][a-z\d_-]{0,63}$/iu.test(language)
        ? [
            {
              url: target,
              language,
              kind: 'manual' as const,
              path: undefined as string | undefined,
            },
          ]
        : [];
    }),
  };
}

function recordedMedia(response: Response): Candidate | undefined {
  const {
    'content-type': mime,
    'content-range': range,
    'content-length': length,
  } = response.headers();
  const url = response.url();
  if (
    response.status() < 200 ||
    response.status() >= 300 ||
    !(
      response.request().resourceType() === 'media' ||
      mediaMime(mime) ||
      stream({ url, mime })
    )
  )
    return;
  const bytes = Number(range ? /\/(\d+)$/u.exec(range)?.[1] : length);
  return { url, mime, size: bytes > 0 ? bytes : undefined };
}

async function readPage(
  page: Page,
  url: URL,
  signal: AbortSignal,
  settleMs: number,
  checkNavigation?: () => void,
): Promise<
  ReturnType<typeof browserMedia> & {
    headers?: DownloadHeaders;
    login: boolean;
  }
> {
  const network: Candidate[] = [];
  const record = (response: Response) => {
    const candidate = recordedMedia(response);
    if (candidate && network.length < 120) network.push(candidate);
  };
  page.on('response', record);
  let status: number | undefined;
  try {
    try {
      const response = await untilAborted(signal, () =>
        page.goto(url.href, {
          waitUntil: 'domcontentloaded',
          timeout: 20_000,
        }),
      );
      status = response?.status();
    } catch (error) {
      signal.throwIfAborted();
      checkNavigation?.();
      if (!network.length && !directExtension.test(url.href)) throw error;
    }
    checkNavigation?.();
    await delay(settleMs, undefined, { signal });
    const snapshot = await untilAborted(signal, () =>
      page.evaluate(pageMediaSnapshot),
    ).catch((error: unknown) => {
      signal.throwIfAborted();
      if (!network.length && !directExtension.test(url.href)) throw error;
      return {
        url: url.href,
        title: '',
        language: '',
        login: false,
        openGraph: [],
        jsonLd: [],
        sources: [],
        tracks: [],
      } satisfies PageMedia;
    });
    return {
      ...browserMedia(snapshot, network),
      login: snapshot.login || status === 401 || status === 403,
    };
  } finally {
    page.off('response', record);
  }
}

async function visitMediaPage(task: BrowseTask, url: URL, signal: AbortSignal) {
  await resolvePublicWebAddresses(url, 'Media page', signal);
  const persistent = task.persistent;
  const site = persistent && siteFor(url, persistent.sites());
  if (persistent && site) {
    const browser = persistent.browser();
    if (!browser) throw new MediaExtractionError('unavailable');
    return browser.use(
      persistent.task,
      site,
      signal,
      async (page, _errors, operation, _adopted, checkNavigation) => {
        const media = await readPage(
          page,
          url,
          operation,
          browser.timing.mediaSettleMs,
          checkNavigation,
        );
        const headers: DownloadHeaders = async (target, signal) => {
          if (siteFor(target, persistent.sites())?.match !== site.match) return;
          browser.checkOwnerLock(signal);
          const cookies = await untilAborted(signal, () =>
            page.context().cookies(target.href),
          );
          const eligible = cookies.filter(
            (cookie) =>
              !cookie.partitionKey &&
              !/[\r\n\0;]/u.test(cookie.name) &&
              !/[\r\n\0;]/u.test(cookie.value),
          );
          eligible.sort((a, b) => b.path.length - a.path.length);
          if (eligible.length)
            return {
              Cookie: eligible
                .map(({ name, value }) => `${name}=${value}`)
                .join('; '),
            };
        };
        return { ...media, headers };
      },
      undefined,
      persistent.sites,
    );
  }
  return task.browser.use(signal, async ({ browser }, lifetime) => {
    const operation = AbortSignal.any([signal, lifetime]);
    const proxy = await startEgressProxy(operation, { kind: browserPageKind });
    let context: BrowserContext | undefined;
    const close = () => {
      void context?.close().catch(() => {});
    };
    operation.addEventListener('abort', close, { once: true });
    try {
      const session = await anonymousBrowserProfile.open(browser, proxy.url);
      context = session.context;
      operation.throwIfAborted();
      await context.route('**/*', (route) =>
        routeBrowserRead(route, operation),
      );
      await context.routeWebSocket('**/*', (socket) =>
        routeBrowserSocket(socket, operation),
      );
      return await readPage(
        await session.newPage(),
        url,
        operation,
        task.browser.timing.mediaSettleMs,
      );
    } finally {
      operation.removeEventListener('abort', close);
      proxy.close();
      await context?.close().catch(() => {});
    }
  });
}

function estimatedBytes(
  candidate: Candidate,
  duration: number | undefined,
  range?: MediaRange,
) {
  if (candidate.size === undefined) return;
  if (!range) return candidate.size;
  if (duration)
    return (
      (candidate.size *
        Math.max(0, Math.min(range.end, duration) - range.start)) /
      duration
    );
}

export function browserMediaExtractor(
  taskFor: (taskId: string) => BrowseTask | undefined,
): MediaExtractor {
  return {
    name: 'browser',
    handlesBrowserProfile: true,
    supports: () => true,
    async extract(request, context) {
      const { signal, outputDirectory, ffmpeg, proxyUrl, taskId } = context;
      const task = taskId && taskFor(taskId);
      if (!task) throw new MediaExtractionError('unavailable');
      const { candidates, result, tracks, declared, login, headers } =
        await visitMediaPage(task, request.url, signal);
      if (!candidates.length && !tracks.length && !declared)
        throw new MediaExtractionError(login ? 'login' : 'no-media');
      const track = chooseMediaSubtitle(
        tracks,
        mediaSubtitleOrder(request.subtitles, result.language),
        !request.subtitles?.length,
      );
      const selected = tracks.find((item) => item === track);
      if (selected) {
        const name =
          safeExtension(selected.url.pathname) === '.srt'
            ? 'subtitles.srt'
            : 'subtitles.vtt';
        try {
          await downloadMedia(
            selected.url,
            join(outputDirectory, name),
            8 * 1024 ** 2,
            signal,
            { headers },
          );
          selected.path = name;
        } catch {
          signal.throwIfAborted();
        }
      }
      result.subtitles = tracks;
      if (!request.download) return result;
      let issue: MediaExtractionResult['issue'] = 'download';
      for (const candidate of candidates.slice(0, 8)) {
        if (
          (estimatedBytes(candidate, result.duration, request.range) ?? 0) >
          request.maxBytes
        ) {
          issue = 'size';
          continue;
        }
        const url = new URL(candidate.url);
        const clipping = !!request.range || stream(candidate);
        if (clipping && !ffmpeg) {
          issue = 'ffmpeg';
          continue;
        }
        const path = clipping
          ? 'media.mkv'
          : 'media' + safeExtension(url.pathname);
        const output = join(outputDirectory, path);
        try {
          let mime;
          if (clipping && ffmpeg) {
            await clipMedia(
              ffmpeg,
              url,
              output,
              request.range,
              request.maxBytes,
              proxyUrl,
              signal,
            );
            mime = candidate.mime?.startsWith('audio/')
              ? 'audio/x-matroska'
              : 'video/x-matroska';
          } else {
            ({ mime } = await downloadMedia(
              url,
              output,
              request.maxBytes,
              signal,
              { headers },
            ));
          }
          const knownMime = mediaMime(mime) ? mime : candidate.mime;
          if (!mediaMime(knownMime) && !directExtension.test(url.href))
            throw new Error('Response is not direct media');
          return { ...result, file: { path, mime: knownMime ?? mime } };
        } catch (error) {
          await rm(output, { force: true });
          signal.throwIfAborted();
          if (error instanceof MediaSizeLimit) issue = 'size';
        }
      }
      return { ...result, issue };
    },
  };
}
