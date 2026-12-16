import { renderContextLine } from '@tsugimori/plugin-sdk';

const namedEntities: Readonly<Record<string, string>> = {
  amp: '&',
  apos: "'",
  gt: '>',
  lt: '<',
  nbsp: ' ',
  quot: '"',
};
export const htmlMarkup =
  /<!--[\s\S]*?(?:-->|$)|(<(script|style|template|noscript|textarea|title)(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>)([\s\S]*?)(?:<\/\2\s*>|$)|<(?=[!/?a-z])(?:[^<>"']|"[^"]*"|'[^']*')*>/gi;
const attributePattern =
  /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+)))?/g;
const windowData = /\bwindow\s*\.\s*(__[\w$]+__)\s*=\s*(?:\{|\[)/u;
const snippetContext = 300;

export interface PageSourceSearch {
  sourceFind?: string;
  sourceOffset?: number;
}

export const pageSourceProperties = {
  sourceFind: {
    type: 'string',
    minLength: 1,
    maxLength: 200,
    description: 'Search the page source for a case-insensitive substring.',
  },
  sourceOffset: {
    type: 'integer',
    minimum: 0,
    description: 'Skip this many source matches before returning up to 10.',
  },
} as const;

export const textOffsetProperties = {
  textOffset: {
    type: 'integer',
    minimum: 0,
    description:
      'Return the readable text from this character offset. Use the offsets listed in the hint of a truncated result.',
  },
} as const;

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** Moves an offset back by one so a page never starts inside a surrogate pair. */
export function textPageStart(text: string, offset: number) {
  const start = Math.min(offset, text.length);
  return start > 0 &&
    isLowSurrogate(text.charCodeAt(start)) &&
    isHighSurrogate(text.charCodeAt(start - 1))
    ? start - 1
    : start;
}

/** Ends a page of at most `limit` characters without splitting a surrogate pair. */
export function textPageEnd(text: string, start: number, limit: number) {
  const end = Math.min(text.length, start + Math.max(0, limit));
  return end > start &&
    end < text.length &&
    isHighSurrogate(text.charCodeAt(end - 1))
    ? end - 1
    : end;
}

/**
 * Describes where a returned page of readable text sits in the whole text and
 * lists the offsets of the remaining pages. `missing` explains text that was
 * never read, such as a body cut at a byte limit.
 */
export function textPageNotice({
  end,
  missing,
  offset,
  pageSize,
  start,
  total,
}: {
  end: number;
  missing?: string;
  offset: number;
  pageSize: number;
  start: number;
  total: number;
}): { hint: string; incomplete?: true } | undefined {
  if (offset > 0 && offset >= total)
    return {
      hint: [
        `textOffset ${offset} is at or past the end of the text, which has ${total} characters.`,
        missing,
      ]
        .filter(Boolean)
        .join(' '),
    };
  if (end >= total && !missing) return;
  const offsets: number[] = [];
  for (let next = end; next < total; next += pageSize) offsets.push(next);
  return {
    incomplete: true,
    hint: [
      `This part is characters ${start}–${end} of ${total}.`,
      offsets.length &&
        `Read the rest with textOffset ${offsets.join(', ')}; you can call several of them in parallel in the same turn. Each call reads the page again, so a different totalChars means the page changed between calls.`,
      missing,
      offsets.length
        ? 'When the question is about the whole page, such as its conclusion, a comparison, a summary, or your opinion of it, read the remaining parts before answering. When you only need specific information, read only the parts that contain it. If you answer without reading every part, say in your reply which parts you did not read.'
        : 'If you answer about the whole page, say in your reply that its end could not be read.',
    ]
      .filter(Boolean)
      .join(' '),
  };
}

export function decodeHtmlEntities(text: string) {
  return text.replace(
    /&(#(?:x[0-9a-f]+|\d+)|[a-z]+);/gi,
    (entity: string, code: string) => {
      if (!code.startsWith('#'))
        return Object.hasOwn(namedEntities, code)
          ? namedEntities[code]!
          : entity;
      const hex = code[1]?.toLowerCase() === 'x';
      const point = Number.parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10);
      return point <= 0x10ffff && (point < 0xd800 || point > 0xdfff)
        ? String.fromCodePoint(point)
        : '\ufffd';
    },
  );
}

export function htmlAttributes(tag: string) {
  const attributes = new Map<string, string>();
  const start = tag.search(/[\s/>]/u);
  for (const [, name, quoted, singleQuoted, unquoted] of tag
    .slice(start)
    .matchAll(attributePattern)) {
    const key = name!.toLowerCase();
    if (!attributes.has(key))
      attributes.set(
        key,
        decodeHtmlEntities(quoted ?? singleQuoted ?? unquoted ?? ''),
      );
  }
  return attributes;
}

export function renderWebText(text: string, limit: number) {
  return renderContextLine({
    source: 'external',
    trust: 'untrusted',
    content: text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, ''),
  });
}

export interface DataBlock {
  bytes: number;
  id: string;
  type: string;
}

export interface SourceMatch {
  block: string;
  offset: number;
  snippet: string;
}

export interface PageSourceResult {
  pageData: {
    dataBlocks: DataBlock[];
    jsonLd: string[];
    meta: Record<string, string>;
  };
  sourceMatchCount?: number;
  sourceMatches?: SourceMatch[];
}

function serialiseJson(text: string) {
  try {
    return JSON.stringify(JSON.parse(text));
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof RangeError))
      throw error;
  }
}

export const sliceWebText = (text: string, start?: number, end?: number) =>
  text.slice(start, end);

export function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

export function inspectPageSource(
  sources: readonly string[],
  { sourceFind, sourceOffset = 0 }: PageSourceSearch,
  redact = sliceWebText,
  html = true,
): PageSourceResult {
  const dataBlocks: DataBlock[] = [];
  const jsonLd: string[] = [];
  const meta = new Map<string, string>();
  const sourceMatches: SourceMatch[] = [];
  let sourceMatchCount = 0;
  const pattern = sourceFind && new RegExp(escapeRegExp(sourceFind), 'giu');
  const uniqueSources = new Set(sources);
  const seenSnippets = new Set<string>();
  const seenBlocks = new Set<string>();
  const seenJsonLd = new Set<string>();
  const setMeta = (key: string, value: string) => {
    if (meta.size < 15 && !meta.has(key))
      meta.set(key, renderWebText(redact(value), 300));
  };

  for (const [sourceIndex, source] of [...uniqueSources].entries()) {
    const search = (block: string, text: string, htmlOffset?: number) => {
      if (!pattern) return;
      const context = htmlOffset === undefined ? text : source;
      for (const { 0: match, index } of text.matchAll(pattern)) {
        const offset = (htmlOffset ?? 0) + index;
        const start = Math.max(0, offset - snippetContext);
        const end = offset + match.length + snippetContext;
        if (uniqueSources.size > 1) {
          const snippet = context.slice(start, end);
          if (sourceIndex === 0) seenSnippets.add(snippet);
          else if (seenSnippets.has(snippet)) continue;
        }
        if (sourceMatchCount++ < sourceOffset || sourceMatches.length === 10)
          continue;
        sourceMatches.push({
          block: redact(block),
          offset,
          snippet: renderWebText(
            redact(context, start, end),
            match.length + 2 * snippetContext,
          ),
        });
      }
    };
    let base = 0;
    const blocksInSource = new Set<string>();
    if (html)
      for (const {
        0: markup,
        1: opening,
        2: tag,
        3: body,
        index,
      } of source.matchAll(htmlMarkup)) {
        const kind = tag?.toLowerCase();
        if (kind === 'title') {
          setMeta(
            'title',
            decodeHtmlEntities(body!).trim().replace(/\s+/gu, ' '),
          );
        } else if (/^<meta[\s/>]/i.test(markup)) {
          const attrs = htmlAttributes(markup);
          const name = (
            attrs.get('property') ?? attrs.get('name')
          )?.toLowerCase();
          const value = attrs.get('content');
          if (
            value !== undefined &&
            name &&
            /^(?:title|description|(?:og|twitter):\S+)$/u.test(name)
          )
            setMeta(name, value);
        } else if (kind === 'script') {
          const attrs = htmlAttributes(opening!);
          const type = (attrs.get('type') ?? '').trim();
          const mediaType = type.toLowerCase();
          const id =
            attrs.get('id') ||
            (!attrs.has('src') && windowData.exec(body!)?.[1]) ||
            '';
          const isJsonLd = mediaType === 'application/ld+json';
          const listBlock = Boolean(id) || mediaType === 'application/json';
          if (!isJsonLd && !listBlock) continue;

          const raw = body!;
          const json =
            pattern || (isJsonLd && jsonLd.length < 3)
              ? serialiseJson(raw)
              : undefined;
          if (isJsonLd && jsonLd.length < 3) {
            const value = json ?? raw;
            if (!seenJsonLd.has(value)) {
              seenJsonLd.add(value);
              jsonLd.push(renderWebText(redact(value), 2_000));
            }
          }
          if (listBlock && dataBlocks.length < 20) {
            const bytes = Buffer.byteLength(raw);
            const key = JSON.stringify([id, type, bytes]);
            if (!seenBlocks.has(key)) {
              blocksInSource.add(key);
              dataBlocks.push({
                id: renderWebText(redact(id), Infinity),
                type: renderWebText(redact(type), Infinity),
                bytes,
              });
            }
          }
          if (pattern) {
            const start = index + opening!.length;
            search('html', source.slice(base, start), base);
            search(id || type, json?.replace(/\\(["\\])/g, '$1') ?? raw);
            base = start + raw.length;
          }
        }
      }
    for (const key of blocksInSource) seenBlocks.add(key);
    search('html', source.slice(base), base);
  }
  return {
    pageData: {
      meta: Object.fromEntries(
        [...meta].map(([key, value]) => [redact(key), value]),
      ),
      jsonLd,
      dataBlocks,
    },
    ...(pattern && { sourceMatches, sourceMatchCount }),
  };
}
