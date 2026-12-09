import type { Config } from '@tsugimori/config';
import type { ApprovalText, TextRange } from '@tsugimori/plugin-sdk';

import { diff } from 'node:util';

import { approvalContentLimit, approvalMessages } from './approval-messages.ts';

/** One file of a content change, before and after. */
export interface FileChange {
  /** Text after the change, or undefined when the change deletes the file. */
  after: string | undefined;
  /** Text before the change: undefined for a new file, null when it is not text. */
  before: null | string | undefined;
  path: string;
}

export type ChangeNoun = keyof ReturnType<
  typeof approvalMessages
>['changes']['nouns'];

/** One place where the text changes. */
export interface ChangeHunk {
  /** Text the change adds, in order. */
  added: string;
  /** Unchanged unit right before the place, undefined at the start of the file. */
  anchor: string | undefined;
  /** Text the change removes, in order. */
  removed: string;
}

// Prose files show sentences as wrapped text; other files show lines as code.
const proseExtensions = new Set([
  '',
  '.adoc',
  '.markdown',
  '.md',
  '.mdx',
  '.org',
  '.rst',
  '.txt',
]);

function isProse(path: string) {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return proseExtensions.has(dot > 0 ? name.slice(dot).toLowerCase() : '');
}

// A sentence ends at a Chinese 。！？, at an English . ! ? followed by
// whitespace or the end of the text, or at a line break. Closing quotes and
// brackets stay with the sentence.
const sentenceEnd =
  /[。！？][」』）〕】》"'’”)\]]*|[.!?][」』）〕】》"'’”)\]]*(?=\s|$)|\n/gu;

/**
 * Split text into units that join back to the same text: sentences and the
 * whitespace between them for prose, lines for other files.
 */
export function changeUnits(text: string, prose: boolean) {
  const units: string[] = [];
  let start = 0;
  if (!prose) {
    let end = text.indexOf('\n');
    while (end !== -1) {
      units.push(text.slice(start, end + 1));
      start = end + 1;
      end = text.indexOf('\n', start);
    }
    if (start < text.length) units.push(text.slice(start));
    return units;
  }
  const push = (piece: string) => {
    const body = piece.trim();
    if (!body) {
      // Whitespace between sentences forms one unit.
      if (units.length && !units.at(-1)!.trim())
        units[units.length - 1] += piece;
      else units.push(piece);
      return;
    }
    const offset = piece.indexOf(body);
    if (offset) push(piece.slice(0, offset));
    units.push(body);
    if (offset + body.length < piece.length)
      push(piece.slice(offset + body.length));
  };
  for (const match of text.matchAll(sentenceEnd)) {
    const end = match.index + match[0].length;
    push(text.slice(start, end));
    start = end;
  }
  if (start < text.length) push(text.slice(start));
  return units;
}

// Bound the work of Myers diff for changes with many units.
const maxDiffUnits = 4000;

/**
 * The places where `after` differs from `before`, in sentence units for prose
 * and line units otherwise. Adjacent removals and additions in one line form
 * one place.
 */
export function changeHunks(
  before: string,
  after: string,
  prose: boolean,
): ChangeHunk[] {
  const a = changeUnits(before, prose);
  const b = changeUnits(after, prose);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix])
    prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a.at(-1 - suffix) === b.at(-1 - suffix)
  )
    suffix++;
  const removed = a.slice(prefix, a.length - suffix);
  const added = b.slice(prefix, b.length - suffix);
  if (!removed.length && !added.length) return [];
  // node:util diff marks units of the first list 1 and of the second -1.
  const entries: [number, string][] =
    !removed.length ||
    !added.length ||
    removed.length + added.length > maxDiffUnits
      ? [
          ...removed.map((unit): [number, string] => [1, unit]),
          ...added.map((unit): [number, string] => [-1, unit]),
        ]
      : diff(removed, added);
  const hunks: ChangeHunk[] = [];
  let index = prefix;
  let current: ChangeHunk | undefined;
  // Unchanged spaces between sentences of one line keep a place together.
  let between = '';
  for (const [operation, unit] of entries) {
    if (!operation) {
      index++;
      if (current && prose && !unit.trim() && !unit.includes('\n'))
        between += unit;
      else {
        current = undefined;
        between = '';
      }
      continue;
    }
    if (current) {
      current.removed += between;
      current.added += between;
    } else {
      let anchor = index - 1;
      while (anchor >= 0 && !a[anchor]!.trim()) anchor--;
      current = { anchor: a[anchor], added: '', removed: '' };
      hunks.push(current);
    }
    between = '';
    if (operation === 1) {
      current.removed += unit;
      index++;
    } else current.added += unit;
  }
  return hunks;
}

const listMarker = /^[ \t]*(?:[-*+]|\d+[.)]|#{1,6}|>)[ \t]+/u;

/** Prose as shown on the card, optionally without list or heading markers. */
function proseText(text: string, markers: boolean) {
  const lines = text
    .split('\n')
    .map((line) => (markers ? line : line.replace(listMarker, '')).trimEnd());
  while (lines.length && !lines[0]!.trim()) lines.shift();
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  return lines.join('\n').trim();
}

/** Code as shown on the card: without blank lines at the edges. */
function codeText(text: string) {
  return text.replace(/^(?:[^\S\n]*\n)+/u, '').trimEnd();
}

/** The end of the unchanged text before an addition, at most a short clause. */
function anchorText(anchor: string, prose: boolean) {
  const line =
    anchor
      .split('\n')
      .map((part) => part.trim())
      .findLast(Boolean) ?? '';
  const text = prose ? line.replace(listMarker, '') : line;
  if (text.length <= 24) return text;
  const clause = text.slice(
    Math.max(
      ...['，', '；', '：', '、', ', ', '; ', ': '].map(
        (mark) => text.lastIndexOf(mark) + mark.length,
      ),
    ),
  );
  const tail =
    clause.length >= 4 && clause.length <= 24 ? clause : text.slice(-24);
  return '…' + tail.trim();
}

class Builder {
  code: TextRange[] = [];
  text = '';

  add(text: string) {
    this.text += text;
    return this;
  }

  addCode(text: string) {
    this.code.push({ offset: this.text.length, length: text.length });
    this.text += text;
    return this;
  }

  append(other: ApprovalText) {
    for (const range of other.code)
      this.code.push({ ...range, offset: range.offset + this.text.length });
    this.text += other.text;
    return this;
  }

  done(): ApprovalText {
    return { text: this.text, code: this.code };
  }
}

/**
 * The card content for a content change: a summary line, then each file with
 * each changed place as its original and new text, the content of a new file,
 * or the path of a deleted one. When that does not fit on a card, the preview
 * stops between places and counts the rest.
 */
export function changeCard({
  files,
  locale,
  noun,
  summary,
}: {
  files: readonly FileChange[];
  locale: Config['locale'];
  noun: ChangeNoun;
  summary?: string;
}): { description: ApprovalText; preview?: ApprovalText } {
  const m = approvalMessages(locale);
  const c = m.changes;
  const verb = files.every(({ before }) => before === undefined)
    ? c.verbs.add
    : files.every(({ after }) => after === undefined)
      ? c.verbs.delete
      : c.verbs.edit;
  const title = c.title(verb, c.nouns[noun]);
  const header = summary ? title + m.separator + summary : title;

  // A label with text, or with a code block on the next line.
  const field = (label: string, text: string, prose: boolean) =>
    prose || !text
      ? new Builder().add(label + m.separator + (text || c.whitespace))
      : new Builder().add(label + m.separator.trimEnd() + '\n').addCode(text);
  const block = (text: string, prose: boolean) =>
    prose || !text
      ? new Builder().add(text || c.whitespace)
      : new Builder().addCode(text);

  const sections = files.map(({ path, before, after }) => {
    const prose = isProse(path);
    const show = (text: string, markers: boolean) =>
      prose ? proseText(text, markers) : codeText(text);
    if (after === undefined)
      return before === undefined
        ? { label: path + c.unchanged, items: [], count: 0 }
        : { label: path + c.deletedFile, items: [], count: 1 };
    if (before === undefined)
      return {
        label: path + c.newFile,
        items: [block(show(after, true), prose).done()],
        count: 1,
      };
    if (before === null)
      return {
        label: path,
        items: [
          field(c.before, c.notText, true)
            .add('\n')
            .append(field(c.after, show(after, true), prose).done())
            .done(),
        ],
        count: 1,
      };
    const items = changeHunks(before, after, prose).map((hunk) => {
      let removed = show(hunk.removed, false);
      let added = show(hunk.added, false);
      // Keep the markers when the change is only in a marker.
      if (removed === added) {
        removed = show(hunk.removed, true);
        added = show(hunk.added, true);
      }
      if (removed === added) return new Builder().add(c.whitespace).done();
      if (!hunk.removed.trim()) {
        const anchor = hunk.anchor && anchorText(hunk.anchor, prose);
        return new Builder()
          .add((anchor ? c.addAfter(anchor) : c.addAtStart) + '\n')
          .append(block(added, prose).done())
          .done();
      }
      if (!hunk.added.trim()) return field(c.removed, removed, prose).done();
      return field(c.before, removed, prose)
        .add('\n')
        .append(field(c.after, added, prose).done())
        .done();
    });
    return {
      label: items.length ? path : path + c.unchanged,
      items,
      count: items.length,
    };
  });

  const opening = (index: number, label: string) =>
    (index ? '\n\n' : '\n') + label;
  const description = new Builder().add(header);
  for (const [index, { label, items }] of sections.entries()) {
    description.add(opening(index, label));
    for (const item of items) description.add('\n\n').append(item);
  }
  const full = description.done();
  if (full.text.length <= approvalContentLimit) return { description: full };

  const total = sections.reduce((sum, { count }) => sum + count, 0);
  // Leave room for the count line, which is shorter than this in every locale.
  const room = approvalContentLimit - 32;
  const preview = new Builder().add(header);
  let shown = 0;
  fill: for (const [index, { label, items, count }] of sections.entries()) {
    const start = opening(index, label);
    if (!items.length) {
      if (preview.text.length + start.length > room) break;
      preview.add(start);
      shown += count;
      continue;
    }
    for (const [position, item] of items.entries()) {
      const next = (position ? '' : start) + '\n\n';
      if (preview.text.length + next.length + item.text.length > room)
        break fill;
      preview.add(next).append(item);
      shown++;
    }
  }
  if (total > shown) preview.add('\n\n' + c.more(total - shown));
  return { description: full, preview: preview.done() };
}
