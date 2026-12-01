import type { OutboundMessage, OutboundPart } from '@tsugimori/plugin-sdk';

import { renderMarkdown } from '@tsugimori/plugin-sdk';

const maxText = 5000;

export type MessageChunk = OutboundPart & { continuesText?: boolean };

export function mergeTextParts(chunks: MessageChunk[], maxParts: number) {
  if (chunks.length <= maxParts) return chunks;

  const merged: OutboundPart[] = [];
  const run: string[] = [];
  const flushText = () => {
    if (!run.length) return;
    for (const text of splitText(run.join(''), true)) merged.push({ text });
    run.length = 0;
  };

  for (const chunk of chunks) {
    if ('text' in chunk) {
      if (run.length && !chunk.continuesText) run.push('\n\n');
      run.push(chunk.text);
    } else {
      flushText();
      merged.push(chunk);
    }
  }
  flushText();
  return merged;
}

export function messageParts(
  message: OutboundMessage,
  maxParts?: number,
  fallbackToSource = false,
) {
  let text = message.text;
  if (message.format === 'markdown' && !message.approval) {
    const rendered = renderMarkdown(
      text,
      new Map(),
      message.parseTextMentions !== false,
      true,
      { tables: 'bullets' },
    );
    let end = 0;
    let plain = '';
    for (const entity of rendered.entities) {
      if (entity.type !== 'text_link') continue;
      const next = entity.offset + entity.length;
      plain += rendered.text.slice(end, next);
      if (rendered.text.slice(entity.offset, next) !== entity.url)
        plain += ` (${entity.url})`;
      end = next;
    }
    text = plain + rendered.text.slice(end);
  }
  if (fallbackToSource && !text.trim()) text = message.text;
  if (!text.trim()) throw new Error('Empty LINE message');

  const parts = splitText(text, true);
  if (maxParts === undefined || parts.length <= maxParts) return parts;
  // Pack the reply densely when paragraph boundaries would require a push.
  return splitText(text, false);
}

function splitText(text: string, preferBoundaries: boolean) {
  const parts: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + maxText, text.length);
    if (end < text.length) {
      const window = text.slice(start, end);
      const paragraph = preferBoundaries ? window.lastIndexOf('\n\n') : -1;
      const line = preferBoundaries ? window.lastIndexOf('\n') : -1;
      if (paragraph >= 0) end = start + paragraph + 2;
      else if (line >= 0) end = start + line + 1;
      else if (/[\uD800-\uDBFF]$/u.test(window)) end--;
    }
    parts.push(text.slice(start, end));
    start = end;
  }
  return parts;
}
