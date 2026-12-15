import type {
  MarkdownBlock,
  MarkdownEntity,
  MarkdownText,
  MentionSyntax,
  OutboundMessage,
  TextEntity,
} from '@tsugimori/plugin-sdk';

import { parseMarkdown, userMentionLinks } from '@tsugimori/plugin-sdk';

/** Discord's limit for the content of one message, in characters. */
export const maxMessage = 2_000;

/**
 * `[Name](discord://user?id=1)` places a native mention, which the adapter
 * sends as `<@1>`. Discord user IDs are snowflakes of 17 to 20 digits.
 */
export const discordMentionSyntax: MentionSyntax = {
  linkPrefix: 'discord://user?id=',
  userId: '[1-9]\\d{16,19}',
};

type Span = MarkdownEntity;

const bareUrl = /https?:\/\/[^\s<]+/giu;

/**
 * Escape text so Discord shows it as written. `lineStart` says whether the
 * text begins a line, where `#`, `-`, `>` and `1.` start blocks.
 */
export function escapeText(text: string, lineStart = true) {
  let output = '';
  let end = 0;
  for (const match of text.matchAll(bareUrl)) {
    output += escapePlain(text.slice(end, match.index), lineStart || end > 0);
    // Discord links a bare URL before it reads Markdown in it.
    output += match[0];
    end = match.index + match[0].length;
    lineStart = false;
  }
  return output + escapePlain(text.slice(end), lineStart && end === 0);
}

function escapePlain(text: string, lineStart: boolean) {
  const escaped = text
    .replace(/\\(?=[!-/:-@[-`{-~])/gu, '\\\\')
    .replace(/[*`]/gu, '\\$&')
    .replace(/~~/gu, '\\~\\~')
    .replace(/\|\|/gu, '\\|\\|')
    .replace(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, '\\_')
    .replace(/<(?=[@#:/]|a:|t:|https?:)/giu, '\\<')
    .replace(/\](?=\()/gu, '\\]');
  return escaped.replace(
    /(^|\n)([ \t]*)(#{1,3}[ \t]|-#[ \t]|[-+][ \t]|>|\d+\.(?=[ \t]))/gu,
    (match, before: string, indent: string, marker: string, offset: number) =>
      offset === 0 && !before && !lineStart
        ? match
        : before +
          indent +
          (/^\d/u.test(marker) ? marker.slice(0, -1) + '\\.' : '\\' + marker),
  );
}

function fence(code: string, language = '') {
  // A run of three backticks would end the block early.
  const body = code.replaceAll('```', '`​``');
  return '```' + language + '\n' + body + '\n```';
}

function inlineCode(code: string) {
  if (!code) return '';
  return code.includes('`')
    ? '`` ' + code.replaceAll('``', '`​`') + ' ``'
    : '`' + code + '`';
}

function linkTarget(url: string) {
  return url.replace(
    /[()\s<>]/gu,
    (char) =>
      '%' + char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'),
  );
}

const markers = { bold: '**', italic: '*', strikethrough: '~~' } as const;

/** Wrap each line separately, so a message can be split at any line break. */
function wrapLines(inner: string, marker: string) {
  return inner
    .split('\n')
    .map((line) => {
      const [, lead = '', body = '', trail = ''] =
        /^(\s*)(.*?)(\s*)$/su.exec(line) ?? [];
      return body ? lead + marker + body + marker + trail : line;
    })
    .join('\n');
}

function prefixLines(text: string, prefix: string) {
  return text
    .split('\n')
    .map((line) => prefix + line)
    .join('\n');
}

function contains(outer: Span, inner: Span) {
  return (
    inner.offset >= outer.offset &&
    inner.offset + inner.length <= outer.offset + outer.length
  );
}

/** Render formatted text as Discord Markdown. */
export function renderSpans(
  text: string,
  spans: readonly Span[],
  lineStart = true,
): string {
  const ordered = spans
    .filter(
      ({ offset, length }) =>
        length > 0 && offset >= 0 && offset + length <= text.length,
    )
    .toSorted((a, b) => a.offset - b.offset || b.length - a.length);
  return renderRange(text, 0, text.length, ordered, lineStart);
}

function renderRange(
  text: string,
  start: number,
  end: number,
  spans: readonly Span[],
  lineStart: boolean,
): string {
  let output = '';
  let position = start;
  const atLineStart = () =>
    output ? output.endsWith('\n') : position === start && lineStart;
  for (let index = 0; index < spans.length;) {
    const span = spans[index]!;
    if (span.offset < position) {
      index++;
      continue;
    }
    const spanEnd = Math.min(span.offset + span.length, end);
    output += escapeText(text.slice(position, span.offset), atLineStart());
    const children: Span[] = [];
    for (index++; index < spans.length; index++) {
      const next = spans[index]!;
      if (next.offset >= spanEnd) break;
      if (contains(span, next)) children.push(next);
    }
    const content = text.slice(span.offset, spanEnd);
    const inner = () =>
      renderRange(text, span.offset, spanEnd, children, atLineStart());
    switch (span.type) {
      case 'code':
        output += inlineCode(content);
        break;
      case 'pre':
        if (output && !output.endsWith('\n')) output += '\n';
        output += fence(content, span.language);
        if (spanEnd < end && text[spanEnd] !== '\n') output += '\n';
        break;
      case 'mention':
        output += `<@${span.userId}>`;
        break;
      case 'text_link': {
        const label = inner()
          .replaceAll('\n', ' ')
          .replace(/(?<!\\)[[\]]/gu, '\\$&')
          .trim();
        output += label
          ? `[${label}](${linkTarget(span.url)})`
          : linkTarget(span.url);
        break;
      }
      case 'blockquote':
        if (output && !output.endsWith('\n')) output += '\n';
        output += prefixLines(
          renderRange(text, span.offset, spanEnd, children, true),
          '> ',
        );
        break;
      default:
        output += wrapLines(inner(), markers[span.type]);
    }
    position = spanEnd;
  }
  return output + escapeText(text.slice(position, end), atLineStart());
}

function renderInline(value: MarkdownText) {
  return renderSpans(value.text, value.entities);
}

function renderBlocks(blocks: readonly MarkdownBlock[]): string {
  let output = '';
  for (const block of blocks) {
    switch (block.type) {
      case 'heading': {
        const text = renderInline(block.value);
        output +=
          block.size <= 3
            ? '#'.repeat(block.size) + ' ' + text
            : wrapLines(text, '**');
        break;
      }
      case 'item': {
        const marker = block.marker.replace('• ', '- ');
        if (block.pre !== undefined)
          output +=
            marker.trimEnd() + '\n' + fence(block.value.text, block.pre);
        else
          output +=
            marker + renderSpans(block.value.text, block.value.entities, false);
        break;
      }
      case 'pre':
        output += fence(block.value.text, block.language);
        break;
      case 'table':
        // Discord has no tables, so they keep their columns in a code block.
        output += fence(block.value.text);
        break;
      case 'quote':
        output += prefixLines(renderBlocks(block.blocks), '> ');
        break;
      default:
        output += renderInline(block.value);
    }
    if (block.lineBreak) output += '\n';
  }
  return output;
}

function explicitSpans(entities: readonly TextEntity[] | undefined): Span[] {
  return (entities ?? []).map((entity): Span =>
    entity.type === 'expandableQuote'
      ? { offset: entity.offset, length: entity.length, type: 'blockquote' }
      : entity,
  );
}

/** The message as one Discord Markdown text, before splitting. */
export function discordContent(
  message: Pick<
    OutboundMessage,
    | 'approval'
    | 'entities'
    | 'format'
    | 'mentions'
    | 'parseTextMentions'
    | 'text'
  >,
) {
  const parseMentions =
    message.parseTextMentions !== false && discordMentionSyntax;
  let content: string;
  const mentioned = new Set<string>();
  if (message.format === 'markdown' && !message.approval) {
    const explicit = new Map(
      (message.entities ?? []).map((entity) => [entity.offset, entity]),
    );
    const blocks = parseMarkdown(message.text, explicit, parseMentions, {
      tables: 'pre',
    });
    content = renderBlocks(blocks);
  } else {
    const spans = explicitSpans(message.entities);
    if (parseMentions)
      for (const link of userMentionLinks(message.text, parseMentions)) {
        const overlaps = spans.some(
          ({ offset, length }) =>
            link.start < offset + length && offset < link.end,
        );
        if (!overlaps)
          spans.push({
            type: 'mention',
            offset: link.start,
            length: link.end - link.start,
            userId: link.userId,
          });
      }
    content = renderSpans(message.text, spans);
  }
  for (const match of content.matchAll(/<@(\d+)>/gu)) mentioned.add(match[1]!);
  const remaining = (message.mentions ?? []).filter(
    (userId) => /^\d+$/u.test(userId) && !mentioned.has(userId),
  );
  if (remaining.length)
    content +=
      (content.trim() ? '\n\n' : '') +
      remaining.map((userId) => `<@${userId}>`).join(' ');
  return content;
}

const fenceLine = /^((?:> )*)```/u;

function closing(open: string | undefined) {
  return open === undefined ? '' : '\n' + fenceLine.exec(open)![1] + '```';
}

/**
 * Split Discord Markdown into messages of at most `limit` characters, at line
 * breaks where possible. A code block cut in two is closed at the end of one
 * message and opened again with its language in the next.
 */
export function splitContent(content: string, limit = maxMessage): string[] {
  const chunks: string[] = [];
  let open: string | undefined;
  const reopen = () => (open === undefined ? '' : open + '\n');
  let current = '';
  const flush = () => {
    const chunk = current.replace(/\n+$/u, '') + closing(open);
    if (chunk.trim()) chunks.push(chunk);
    current = reopen();
  };
  const lines = content.split('\n');
  for (const [index, raw] of lines.entries()) {
    let rest = raw + (index < lines.length - 1 ? '\n' : '');
    const toggles = fenceLine.test(raw);
    for (;;) {
      const after = toggles
        ? open === undefined
          ? raw.trimEnd()
          : undefined
        : open;
      if (current.length + rest.length + closing(after).length <= limit) {
        current += rest;
        open = after;
        break;
      }
      if (current !== reopen()) {
        flush();
        continue;
      }
      // One line longer than a message: cut it at a space, or anywhere.
      const room = limit - current.length - closing(open).length;
      let cut = rest.lastIndexOf(' ', room);
      if (cut < room / 2) cut = room;
      if (/[\uD800-\uDBFF]/u.test(rest[cut - 1] ?? '')) cut--;
      current += rest.slice(0, cut);
      rest = rest.slice(cut);
      flush();
    }
  }
  const last = current.replace(/\n+$/u, '');
  if (last.trim() && last !== reopen().trimEnd()) chunks.push(last);
  return chunks;
}

/** Discord Markdown split into messages. */
export function discordMessageParts(
  message: Parameters<typeof discordContent>[0],
  limit = maxMessage,
) {
  return splitContent(discordContent(message), limit);
}

export interface MentionedUser {
  global_name?: string | null;
  id: string;
  member?: { nick?: string | null };
  username?: string;
}

/**
 * Turn `<@id>` and `<@!id>` into readable `@name` and report where each
 * mention is, in UTF-16 code units.
 */
export function inboundText(
  content: string,
  mentions: readonly MentionedUser[],
) {
  const names = new Map(
    mentions.map((user) => [
      user.id,
      user.member?.nick || user.global_name || user.username,
    ]),
  );
  const userMentions: { length: number; offset: number; userId: string }[] = [];
  let text = '';
  let end = 0;
  for (const match of content.matchAll(/<@!?(\d{1,20})>/gu)) {
    const userId = match[1]!;
    const name = names.get(userId);
    if (!name) continue;
    text += content.slice(end, match.index);
    const label = '@' + name;
    userMentions.push({ offset: text.length, length: label.length, userId });
    text += label;
    end = match.index + match[0].length;
  }
  return { text: text + content.slice(end), userMentions };
}
