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
