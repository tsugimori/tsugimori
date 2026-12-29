import type { MarkdownBlock, MarkdownText } from '@tsugimori/plugin-sdk';

import { renderMarkdownBlocks } from '@tsugimori/plugin-sdk';

/** A piece of a message as a range of the text `renderMarkdownBlocks` returns. */
type Segment =
  | { type: 'blank' }
  | {
      end: number;
      indent: number;
      number?: number;
      start: number;
      type: 'item';
    }
  | {
      end: number;
      indent: number;
      start: number;
      title: boolean;
      type: 'text';
    };

interface List {
  indent: number;
  number?: number;
  tag: 'ol' | 'ul';
}

// Teams on phones shows adjacent paragraphs and list items without any space.
const blankLine = '<p>&nbsp;</p>';
const itemGap = '<br>&nbsp;';

function isBoldLine({ text, entities }: MarkdownText) {
  return (
    !text.includes('\n') &&
    entities.some(
      ({ type, offset, length }) =>
        type === 'bold' && offset === 0 && length === text.trimEnd().length,
    )
  );
}

function segments(blocks: readonly MarkdownBlock[], offset = 0): Segment[] {
  const output: Segment[] = [];
  for (const block of blocks) {
    const { text } = renderMarkdownBlocks([{ ...block, lineBreak: false }]);
    const end = offset + text.length;
    switch (block.type) {
      case 'blank':
        output.push({ type: 'blank' });
        break;
      case 'item':
        output.push({
          type: 'item',
          start: end - block.value.text.length,
          end,
          indent: block.indent,
          number: block.number,
        });
        break;
      case 'quote':
        output.push(...segments(block.blocks, offset));
        break;
      case 'table': {
        // A table arrives as bullet lines, with a blank line between its rows.
        let start = offset;
        for (const line of text.split('\n')) {
          const lineEnd = start + line.length;
          if (line.startsWith('• '))
            output.push({
              type: 'item',
              start: start + 2,
              end: lineEnd,
              indent: 0,
            });
          else if (line)
            output.push({
              type: 'text',
              start,
              end: lineEnd,
              indent: 0,
              title: false,
            });
          else output.push({ type: 'blank' });
          start = lineEnd + 1;
        }
        break;
      }
      default:
        if (text)
          output.push({
            type: 'text',
            start: offset,
            end,
            indent:
              block.type === 'paragraph'
                ? text.length - text.trimStart().length
                : 0,
            title:
              block.type === 'heading' ||
              (block.type === 'paragraph' && isBoldLine(block.value)),
          });
    }
    offset = end + (block.lineBreak ? 1 : 0);
  }
  return output;
}

/**
 * Lays Markdown blocks out as Teams paragraphs and lists. `inline` renders a
 * range of the text that `renderMarkdownBlocks` returns for the same blocks,
 * and `prefix` is HTML that starts the first paragraph.
 */
export function layoutBlocks(
  blocks: readonly MarkdownBlock[],
  text: string,
  inline: (start: number, end: number) => string,
  prefix: string,
) {
  const lists: List[] = [];
  let html = prefix && `<p>${prefix}`;
  let paragraph = Boolean(prefix);
  let started = false;
  let gap = false;
  const closeList = () => {
    html += `</li></${lists.pop()!.tag}>`;
  };

  for (const segment of segments(blocks)) {
    if (segment.type === 'blank') {
      gap = started;
      continue;
    }
    const { start, end, indent } = segment;
    if (segment.type === 'item') {
      if (paragraph) html += '</p>';
      paragraph = false;
      if (lists.length) html += itemGap;
      else if (gap) html += blankLine;
      while (lists.length > 1 && indent <= lists.at(-1)!.indent - 2)
        closeList();
      const { number } = segment;
      const tag = number === undefined ? 'ul' : 'ol';
      const list = lists.at(-1);
      const nested = list && indent >= list.indent + 2;
      if (
        list?.tag === tag &&
        !nested &&
        // `1. 1. 1.` counts up; any other jump starts at the written number.
        (number === list.number || number === list.number! + 1)
      ) {
        html += '</li>';
        list.number = number;
      } else {
        if (list && !nested) closeList();
        html +=
          number === undefined || number === 1
            ? `<${tag}>`
            : `<${tag} start="${number}">`;
        lists.push({ tag, number, indent });
      }
      html += '<li>' + inline(start, end);
    } else if (lists.length && indent >= lists[0]!.indent + 2) {
      // An indented paragraph after an item continues that item.
      while (lists.length > 1 && indent < lists.at(-1)!.indent + 2) closeList();
      if (!/<\/[ou]l>$/u.test(html)) html += gap ? '<br><br>' : '<br>';
      let line = start;
      html += text
        .slice(start, end)
        .split('\n')
        .map((source) => {
          const from = line + source.length - source.trimStart().length;
          line += source.length + 1;
          return inline(from, from + source.trim().length);
        })
        .join('<br>');
    } else {
      while (lists.length) closeList();
      const apart = started && (gap || segment.title);
      if (paragraph && apart) html += '</p>';
      if (apart) html += blankLine;
      if (!paragraph || apart) html += '<p>';
      else if (started) html += '<br>';
      html += inline(start, end);
      paragraph = true;
    }
    started = true;
    gap = false;
  }
  while (lists.length) closeList();
  return paragraph ? html + '</p>' : html;
}
