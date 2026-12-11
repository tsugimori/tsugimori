import type { WebRouteResolver } from '@tsugimori/plugin-sdk';
import type { Page } from 'playwright-core';

import {
  readWebBody,
  requestPublicWeb,
  RouteUnavailable,
} from '@tsugimori/egress';
import { ToolFailure } from '@tsugimori/plugin-sdk';

type JsonObject = Record<string, unknown>;

export interface BrowserMedia {
  kind: 'image' | 'video';
  url: string;
}

type MediaCandidate = {
  kind: BrowserMedia['kind'];
  type?: string;
  url: unknown;
};

export interface BrowserPost {
  author: string;
  id: string;
  likeCount?: number;
  /** Links in the post text or its link preview; set by web.read_posts. */
  links?: string[];
  mediaUrls: BrowserMedia[];
  streams: number;
  text: string;
  time?: string;
}

export interface BrowserPostResult {
  post?: BrowserPost;
  replies: BrowserPost[];
  site: 'threads' | 'x';
  source:
    'embedded-json' | 'rendered-page' | 'syndication' | 'extraction-failed';
  totalDirectReplies?: number;
}

function browserPostSite(url: URL) {
  const host = url.hostname.toLowerCase().replace(/^www\.|\.$/g, '');
  if (host === 'threads.com' || host === 'threads.net') return 'threads';
  if (
    ['x.com', 'twitter.com', 'mobile.twitter.com', 'mobile.x.com'].includes(
      host,
    )
  )
    return 'x';
}

export function isXLoginPage(url: URL) {
  return (
    browserPostSite(url) === 'x' &&
    /^\/(?:i\/flow\/)?login\/?$/.test(url.pathname)
  );
}

export function browserPostTarget(url: URL) {
  const site = browserPostSite(url);
  if (site === 'threads') {
    const id = /^\/(?:(?:@|%40)[^/]+\/post|t)\/([\w-]+)\/?$/.exec(
      url.pathname,
    )?.[1];
    if (id) return { id, site } as const;
  }
  if (site === 'x') {
    const id = /^\/(?:[\w]+|i\/web)\/status\/(\d{1,22})(?:\/|$)/.exec(
      url.pathname,
    )?.[1];
    if (id) return { id, site } as const;
  }
}

function object(value: unknown): JsonObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function string(value: unknown) {
  return typeof value === 'string' ? value : undefined;
}

function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function isoTime(value: unknown) {
  const ms =
    typeof value === 'number' ? value * 1000 : Date.parse(string(value) ?? '');
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15
    ? new Date(ms).toISOString()
    : undefined;
}

function isStream(url: URL, type?: string) {
  return (
    url.protocol === 'blob:' ||
    /\.m3u8(?:$|\/)/i.test(url.pathname) ||
    /(?:mpegurl|m3u8)/i.test(type ?? '')
  );
}

function postMedia(values: MediaCandidate[]) {
  const media = new Map<string, BrowserMedia>();
  const streams = new Set<string>();
  for (const { kind, type, url: value } of values) {
    if (typeof value !== 'string' || value.length > 8192) continue;
    const url = URL.parse(value);
    if (!url || url.username || url.password) continue;
    if (isStream(url, type)) {
      if (kind === 'video') streams.add(url.href);
    } else if (url.protocol === 'https:' || url.protocol === 'http:') {
      media.set(url.href, { kind, url: url.href });
    }
  }
  return { mediaUrls: [...media.values()], streams: streams.size };
}

function videoVariants(values: unknown[], urlField: 'src' | 'url') {
  const candidates: MediaCandidate[] = [];
  let direct: { bitrate: number; media: MediaCandidate } | undefined;
  for (const value of values) {
    const variant = object(value);
    if (!variant) continue;
    const source = string(variant[urlField]);
    const url = source && source.length <= 8192 ? URL.parse(source) : null;
    if (!url || url.username || url.password) continue;
    const type = string(variant.content_type);
    const media = { kind: 'video', type, url: source } as const;
    if (isStream(url, type)) {
      candidates.push(media);
      continue;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') continue;
    if (type && type !== 'video/mp4' && !/\.mp4$/i.test(url.pathname)) continue;
    const bitrate = count(variant.bitrate) ?? 0;
    if (!direct || bitrate > direct.bitrate) direct = { bitrate, media };
  }
  if (direct) candidates.push(direct.media);
  return candidates;
}

function getThreadsMedia(post: JsonObject) {
  const carousel = list(post.carousel_media);
  return postMedia(
    (carousel.length ? carousel : [post]).flatMap((item): MediaCandidate[] => {
      const media = object(item);
      const image = object(list(object(media?.image_versions2)?.candidates)[0]);
      return [
        { kind: 'image', url: image?.url },
        ...videoVariants(list(media?.video_versions), 'url'),
      ];
    }),
  );
}

function threadsPost(value: JsonObject): BrowserPost | undefined {
  const id = string(value.code) ?? string(value.shortcode);
  const author = string(object(value.user)?.username);
  if (!id || !author) return;
  const info = object(value.text_post_app_info);
  const fragments = list(object(info?.text_fragments)?.fragments);
  return {
    author,
    id,
    likeCount: count(value.like_count),
    ...getThreadsMedia(value),
    text:
      string(object(value.caption)?.text) ??
      fragments
        .map((fragment) => string(object(fragment)?.plaintext) ?? '')
        .join(''),
    time: isoTime(value.taken_at),
  };
}

function threadsPostLinks(value: JsonObject) {
  const info = object(value.text_post_app_info);
  return externalLinks([
    ...list(object(info?.text_fragments)?.fragments).map(
      (fragment) => object(object(fragment)?.link_fragment)?.uri,
    ),
    object(info?.link_preview_attachment)?.url,
  ]);
}

/**
 * Every Threads post in embedded or fetched JSON, in the order found, with
 * the author it replies to when the data says so.
 */
export function extractThreadsPosts(scripts: readonly string[]) {
  const posts = new Map<
    string,
    { post: BrowserPost & { links: string[] }; replyTo?: string }
  >();
  for (const script of scripts) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(script);
    } catch {
      continue;
    }
    const pending = [parsed];
    while (pending.length) {
      const value = pending.shift();
      if (Array.isArray(value)) {
        pending.push(...value);
        continue;
      }
      const record = object(value);
      if (!record) continue;
      const post = threadsPost(record);
      if (post && !posts.has(post.id)) {
        const replyTo = string(
          object(object(record.text_post_app_info)?.reply_to_author)?.username,
        );
        posts.set(post.id, {
          post: { ...post, links: threadsPostLinks(record) },
          ...(replyTo !== undefined && { replyTo }),
        });
      }
      pending.push(...Object.values(record));
    }
  }
  return posts;
}

function edgeNodes(connection: unknown) {
  return list(object(connection)?.edges).map((edge) =>
    object(object(edge)?.node),
  );
}

export function extractThreadsPost(
  scripts: string[],
  id: string,
): BrowserPostResult {
  const result: BrowserPostResult = {
    replies: [],
    site: 'threads',
    source: 'extraction-failed',
  };
  const posts: JsonObject[] = [];
  const replyConnections: JsonObject[] = [];
  for (const script of scripts) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(script);
    } catch {
      continue;
    }
    const pending = [parsed];
    while (pending.length) {
      const value = pending.pop();
      if (Array.isArray(value)) {
        for (const child of value) pending.push(child);
      }
      const record = object(value);
      if (!record) continue;
      if ((record.code ?? record.shortcode) === id) posts.push(record);
      const media = object(object(record.data)?.media);
      if (media) replyConnections.push(media);
      for (const child of Object.values(record)) pending.push(child);
    }
  }

  let target: JsonObject | undefined;
  for (const candidate of posts) {
    const post = threadsPost(candidate);
    if (!post) continue;
    if (!result.post || (!result.post.time && post.time)) {
      result.post = post;
      target = candidate;
    }
  }
  if (!target) return result;
  result.source = 'embedded-json';
  result.totalDirectReplies = count(
    object(target.text_post_app_info)?.direct_reply_count,
  );
  const matchesTarget = (media: JsonObject) =>
    media === target ||
    (target.pk !== undefined && media.pk === target.pk) ||
    (target.id !== undefined && media.id === target.id);
  const seen = new Set([id]);
  const addReply = (candidate: JsonObject | undefined) => {
    if (!candidate) return;
    const reply = threadsPost(candidate);
    if (reply && !seen.has(reply.id)) {
      seen.add(reply.id);
      result.replies.push(reply);
    }
  };
  for (const media of new Set([target, ...replyConnections])) {
    if (!matchesTarget(media)) continue;
    const info = object(media.text_post_app_info);
    for (const connection of [info?.pinned_replies, info?.direct_replies]) {
      for (const thread of edgeNodes(connection)) {
        // Each edge is a reply thread. Its later posts are replies to that reply.
        addReply(edgeNodes(thread?.posts)[0] ?? thread);
      }
    }
  }
  return result;
}

/** A post rendered on an X page, with the post it was found in order. */
export type RenderedXPost = BrowserPost & { links: string[] };

/** X post IDs since November 2010 are Snowflake IDs that carry their time. */
const snowflakeEpochMs = 1288834974657n;
const firstSnowflake = 30_000_000_000n;

export function xPostTime(id: string) {
  const value = BigInt(id);
  if (value < firstSnowflake) return;
  return isoTime(Number((value >> 22n) + snowflakeEpochMs) / 1000);
}

/**
 * Read every X post rendered on the page, in document order. X ships more
 * than one web client, so this relies on what every post shows: an article
 * whose own link is `/<author>/status/<id>`. The post's text, media, and
 * links are those outside any quoted post, which X renders as a link card
 * inside the article. A post's time comes from its `<time>` element when it
 * has one and otherwise from its ID.
 */
export async function extractRenderedXPosts(
  page: Pick<Page, 'evaluate'>,
): Promise<RenderedXPost[]> {
  const rendered = await page.evaluate(() => {
    const statusPath = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d{1,22})$/;
    const posts = [];
    for (const tweet of document.querySelectorAll('article')) {
      // A quoted post rendered as an article belongs to its outer post.
      if (tweet.parentElement?.closest('article')) continue;
      const insideQuote = (element: Element) => {
        const card = element.closest('[role="link"], [data-href]');
        return card !== null && card !== tweet && tweet.contains(card);
      };
      let own: { author: string; id: string; time?: Element } | undefined;
      for (const link of tweet.querySelectorAll('a[href]')) {
        if (insideQuote(link)) continue;
        const href = link.getAttribute('href')?.split('?')[0] ?? '';
        const [, author, id] = statusPath.exec(href) ?? [];
        if (!author || !id) continue;
        const time = link.querySelector('time') ?? undefined;
        // The post's own link shows its time; other status links, such as
        // one in its text, come after it.
        if (time || link.getAttribute('id')?.endsWith('-time')) {
          own = { author, id, time };
          break;
        }
        own ??= { author, id };
      }
      if (!own) continue;
      const media: { kind: 'image' | 'video'; type?: string; url: string }[] = [
        ...tweet.querySelectorAll<HTMLImageElement>(
          'img[src*="pbs.twimg.com/media/"]',
        ),
      ]
        .filter((image) => !insideQuote(image))
        .map((image) => ({
          kind: 'image',
          url: image.currentSrc || image.src,
        }));
      for (const video of tweet.querySelectorAll('video')) {
        if (insideQuote(video)) continue;
        media.push(
          { kind: 'video', url: video.currentSrc || video.src },
          { kind: 'image', url: video.poster },
        );
        for (const source of video.querySelectorAll('source'))
          media.push({ kind: 'video', type: source.type, url: source.src });
      }
      // The text element of each client, most specific first.
      let text: HTMLElement | undefined;
      for (const selector of [
        '[data-testid="tweetText"]',
        '[id$="-text"]',
        'div[lang][dir="auto"]',
      ]) {
        text = [...tweet.querySelectorAll<HTMLElement>(selector)].find(
          (node) => !insideQuote(node),
        );
        if (text) break;
      }
      const links = [
        ...(text?.querySelectorAll<HTMLAnchorElement>('a[href]') ?? []),
        ...tweet.querySelectorAll<HTMLAnchorElement>(
          '[data-testid="card.wrapper"] a[href]',
        ),
      ]
        .filter((link) => !insideQuote(link))
        .map((link) => link.href);
      posts.push({
        author: own.author,
        id: own.id,
        links,
        media,
        text: text?.innerText ?? '',
        time: own.time?.getAttribute('datetime') ?? null,
      });
    }
    return posts;
  });
  return rendered.flatMap(({ author, id, links, media, text, time }) => {
    if (!text && !media.length) return [];
    const iso = isoTime(time) ?? xPostTime(id);
    return [
      {
        author,
        id,
        links: externalLinks(links),
        ...postMedia(media),
        text,
        ...(iso !== undefined && { time: iso }),
      },
    ];
  });
}

export async function extractRenderedXPost(
  page: Pick<Page, 'evaluate'>,
  id: string,
): Promise<BrowserPost | undefined> {
  const found = (await extractRenderedXPosts(page)).find(
    (post) => post.id === id,
  );
  if (!found) return;
  const { author, mediaUrls, streams, text, time } = found;
  return { author, id, mediaUrls, streams, text, time };
}

/** Keep HTTP(S) links that leave the post's own site, once each. */
function externalLinks(values: readonly unknown[]) {
  const links = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string' || value.length > 8192) continue;
    const url = URL.parse(value);
    if (
      !url ||
      url.username ||
      url.password ||
      (url.protocol !== 'https:' && url.protocol !== 'http:') ||
      browserPostSite(url)
    )
      continue;
    links.add(url.href);
  }
  return [...links];
}

function getXMedia(data: JsonObject) {
  const media: MediaCandidate[] = [];
  for (const entry of [
    ...list(data.mediaDetails),
    ...list(object(data.extended_entities)?.media),
    ...list(object(object(data.legacy)?.extended_entities)?.media),
  ]) {
    const item = object(entry);
    media.push(
      { kind: 'image', url: item?.media_url_https },
      ...videoVariants(list(object(item?.video_info)?.variants), 'url'),
    );
  }
  for (const photo of list(data.photos))
    media.push({ kind: 'image', url: object(photo)?.url });
  media.push(...videoVariants(list(object(data.video)?.variants), 'src'));
  return postMedia(media);
}

function embeddedXPost(data: JsonObject, legacy: JsonObject, id: string) {
  const user =
    object(object(object(data.core)?.user_results)?.result) ??
    object(data.user);
  const author =
    string(object(user?.core)?.screen_name) ??
    string(object(user?.legacy)?.screen_name) ??
    string(user?.screen_name);
  const time = isoTime(legacy.created_at);
  const text = string(legacy.full_text) ?? string(legacy.text);
  if (!author || !time || text === undefined) return;
  return { author, id, time, text, ...getXMedia(data) };
}

export function extractEmbeddedXPosts(scripts: string[], id: string) {
  const candidates: BrowserMedia[] = [];
  const replies = new Map<string, BrowserPost>();
  let post: BrowserPost | undefined;
  let streams = 0;
  for (const script of scripts) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(script);
    } catch {
      continue;
    }
    const pending = [parsed];
    while (pending.length) {
      const value = pending.pop();
      if (Array.isArray(value)) {
        for (const child of value) pending.push(child);
        continue;
      }
      const data = object(value);
      if (!data) continue;
      const legacy = object(data.legacy) ?? data;
      const postId = string(data.rest_id ?? legacy.id_str);
      if (postId === id) {
        const media = getXMedia(data);
        for (const item of media.mediaUrls) candidates.push(item);
        streams = Math.max(streams, media.streams);
        post ??= embeddedXPost(data, legacy, id);
      } else if (
        postId &&
        legacy.in_reply_to_status_id_str === id &&
        !replies.has(postId)
      ) {
        const reply = embeddedXPost(data, legacy, postId);
        if (reply) replies.set(postId, reply);
      }
      for (const child of Object.values(data)) pending.push(child);
    }
  }
  const mediaUrls = postMedia(candidates).mediaUrls;
  return { mediaUrls, streams, post, replies: [...replies.values()] };
}

function xPostLinks(data: JsonObject, legacy: JsonObject) {
  return externalLinks(
    [
      ...list(object(legacy.entities)?.urls),
      ...list(object(object(data.note_tweet)?.entities)?.urls),
    ].map((entry) => object(entry)?.expanded_url),
  );
}

/**
 * Every X post in embedded or fetched JSON, keyed by ID, with the post it
 * replies to. Quoted posts are not listed on their own.
 */
export function extractXPosts(scripts: readonly string[]) {
  const posts = new Map<
    string,
    {
      conversation?: string;
      inReplyTo?: string;
      post: BrowserPost & { links: string[] };
    }
  >();
  for (const script of scripts) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(script);
    } catch {
      continue;
    }
    const pending = [parsed];
    while (pending.length) {
      const value = pending.pop();
      if (Array.isArray(value)) {
        for (const child of value) pending.push(child);
        continue;
      }
      const data = object(value);
      if (!data) continue;
      const legacy = object(data.legacy) ?? data;
      const postId = string(data.rest_id ?? legacy.id_str);
      if (postId && /^\d{1,22}$/.test(postId) && !posts.has(postId)) {
        const post = embeddedXPost(data, legacy, postId);
        if (post)
          posts.set(postId, {
            conversation: string(legacy.conversation_id_str),
            inReplyTo: string(legacy.in_reply_to_status_id_str),
            post: { ...post, links: xPostLinks(data, legacy) },
          });
      }
      for (const [key, child] of Object.entries(data))
        if (key !== 'quoted_status_result' && key !== 'quoted_status')
          pending.push(child);
    }
  }
  return posts;
}

export async function readSyndicatedXPost(
  id: string,
  signal: AbortSignal,
  resolveRoute?: WebRouteResolver,
) {
  const url = new URL('https://cdn.syndication.twimg.com/tweet-result');
  // Public embed requests use a parameter derived from the status ID.
  const token = ((Number(id) / 1e15) * Math.PI)
    .toString(36)
    .replace(/[0.]/g, '');
  url.search = new URLSearchParams({ id, lang: 'en', token }).toString();
  try {
    return await requestPublicWeb(
      {
        accept: 'application/json',
        httpsOnly: true,
        kind: 'X embed',
        openSocket: (url, addresses, signal) =>
          resolveRoute?.(url.hostname)?.connect(
            addresses,
            Number(url.port || 443),
            signal,
          ),
        parentSignal: signal,
        source: url.href,
        timeoutMs: resolveRoute?.(url.hostname) ? 30_000 : 8_000,
      },
      async (response, _url, status): Promise<BrowserPost | undefined> => {
        if (status !== 200) return;
        const body = await readWebBody(response, 512 * 1024);
        if (body.truncated) return;
        const data = object(JSON.parse(body.bytes.toString('utf8')));
        const author = string(object(data?.user)?.screen_name);
        const text = string(data?.text);
        const time = isoTime(data?.created_at);
        if (
          !data ||
          data.id_str !== id ||
          !author ||
          text === undefined ||
          !time
        )
          return;
        return { author, id, ...getXMedia(data), text, time };
      },
    );
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof ToolFailure) || error instanceof RouteUnavailable)
      throw error;
  }
}
