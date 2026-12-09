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

/** One line group of a place: a label, then text or a code block. */
interface Part {
  code: boolean;
  prefix: string;
  prose: boolean;
  suffix?: string;
  text: string;
}

function renderParts(parts: readonly Part[]) {
  const builder = new Builder();
  for (const [index, { code, prefix, suffix, text }] of parts.entries()) {
    builder.add((index ? '\n' : '') + prefix);
    if (code) builder.addCode(text);
    else builder.add(text);
    if (suffix) builder.add(suffix);
  }
  return builder.done();
}

// Characters of unchanged text that place an insertion or removal.
const anchorLength = 20;

/**
 * How one sentence changes when the change only inserts or only removes one
 * run of text: the run, whether it was added, and the unchanged text that
 * places it, lengthened until it occurs once in the original sentence.
 */
export function sentenceEdit(before: string, after: string) {
  const a = Array.from(before);
  const b = Array.from(after);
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
  const added = a.length === prefix + suffix;
  if (!added && b.length !== prefix + suffix) return;
  const longer = added ? b : a;
  const run = longer
    .slice(prefix, longer.length - suffix)
    .join('')
    .trim();
  if (!run) return;
  // An anchor before the run reads backward from it; at the start of the
  // sentence, the anchor is the text that follows the run.
  const leading = !prefix;
  const once = (text: string) =>
    before.indexOf(text) === before.lastIndexOf(text);
  let length = Math.min(anchorLength, leading ? suffix : prefix);
  const anchorAt = (size: number) =>
    leading
      ? a.slice(a.length - suffix, a.length - suffix + size).join('')
      : a.slice(prefix - size, prefix).join('');
  const room = leading ? suffix : prefix;
  while (length < room && !once(anchorAt(length))) length++;
  const text = anchorAt(length).trim();
  if (!text) return;
  const anchor = leading
    ? text + (length < suffix ? '…' : '')
    : (length < prefix ? '…' : '') + text;
  return { added, anchor, before: leading, run };
}

/**
 * The start of `text` in at most `length` characters: whole sentences for
 * prose and whole lines otherwise, or, when the first one is longer, up to
 * the last space or character that fits.
 */
function opening(text: string, length: number, prose: boolean) {
  if (text.length <= length) return text;
  let end = 0;
  for (const unit of changeUnits(text, prose)) {
    if (end + unit.length > length) break;
    end += unit.length;
  }
  const whole = text.slice(0, end).trimEnd();
  if (whole) return whole;
  const head = text.slice(0, length);
  const space = head.search(/\s\S*$/u);
  return (space > 0 ? head.slice(0, space) : head).toWellFormed();
}

/** Text shortened to at most `length` characters, ending in "…" when cut. */
function capped(text: string, length: number) {
  return text.length <= length
    ? text
    : opening(text, length - 1, true).trimEnd() + '…';
}

// The longest summary and path a shortened card shows; the full content sent
// before the card keeps them whole.
const cardSummaryLimit = 1600;
const cardPathLimit = 1024;

/**
 * The card content for a content change: a summary line, then each file with
 * each changed place as its original and new text, the content of a new file,
 * or the path of a deleted one. When that does not fit on a card, the preview
 * stops between places and counts the rest; a first place that is longer than
 * a card by itself shows its start and points to the full content.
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
  const heading = (text?: string) =>
    text ? title + m.separator + text : title;

  // A label with text, or with a code block on the next line.
  const field = (label: string, text: string, prose: boolean): Part =>
    prose || !text
      ? {
          prefix: label + m.separator,
          text: text || c.whitespace,
          code: false,
          prose,
        }
      : {
          prefix: label + m.separator.trimEnd() + '\n',
          text,
          code: true,
          prose,
        };
  const block = (text: string, prose: boolean, prefix = ''): Part => ({
    prefix,
    text: text || c.whitespace,
    code: !prose && Boolean(text),
    prose,
  });

  const sections = files.map(({ path, before, after }) => {
    const prose = isProse(path);
    const show = (text: string, markers: boolean) =>
      prose ? proseText(text, markers) : codeText(text);
    if (after === undefined)
      return before === undefined
        ? { path, suffix: c.unchanged, places: [], count: 0 }
        : { path, suffix: c.deletedFile, places: [], count: 1 };
    if (before === undefined)
      return {
        path,
        suffix: c.newFile,
        places: [[block(show(after, true), prose)]],
        count: 1,
      };
    if (before === null)
      return {
        path,
        suffix: '',
        places: [
          [
            field(c.before, c.notText, true),
            field(c.after, show(after, true), prose),
          ],
        ],
        count: 1,
      };
    const places = changeHunks(before, after, prose).map((hunk): Part[] => {
      let removed = show(hunk.removed, false);
      let added = show(hunk.added, false);
      // Keep the markers when the change is only in a marker.
      if (removed === added) {
        removed = show(hunk.removed, true);
        added = show(hunk.added, true);
      }
      if (removed === added) return [block('', true)];
      if (!hunk.removed.trim()) {
        const anchor = hunk.anchor && anchorText(hunk.anchor, prose);
        return [
          block(
            added,
            prose,
            (anchor ? c.addAfter(anchor) : c.addAtStart) + '\n',
          ),
        ];
      }
      if (!hunk.added.trim()) return [field(c.removed, removed, prose)];
      // Within one sentence, only inserting or only removing one run of text
      // shows that run and where it goes.
      const edit =
        prose &&
        changeUnits(removed, true).filter((unit) => unit.trim()).length === 1 &&
        changeUnits(added, true).filter((unit) => unit.trim()).length === 1
          ? sentenceEdit(removed, added)
          : undefined;
      if (edit?.added)
        return [
          {
            prefix:
              (edit.before
                ? c.addBefore(edit.anchor)
                : c.addAfter(edit.anchor)) +
              m.separator.slice(m.separator.trimEnd().length),
            text: edit.run,
            code: false,
            prose,
          },
        ];
      if (edit)
        return [
          {
            prefix: c.removed + m.separator,
            text: edit.run,
            suffix: edit.before
              ? c.removedBefore(edit.anchor)
              : c.removedAfter(edit.anchor),
            code: false,
            prose,
          },
        ];
      return [field(c.before, removed, prose), field(c.after, added, prose)];
    });
    return {
      path,
      suffix: places.length ? '' : c.unchanged,
      places,
      count: places.length,
    };
  });

  const start = (index: number, label: string) =>
    (index ? '\n\n' : '\n') + label;
  const description = new Builder().add(heading(summary));
  for (const [index, { path, suffix, places }] of sections.entries()) {
    description.add(start(index, path + suffix));
    for (const place of places)
      description.add('\n\n').append(renderParts(place));
  }
  const full = description.done();
  if (full.text.length <= approvalContentLimit) return { description: full };

  const total = sections.reduce((sum, { count }) => sum + count, 0);
  // Leave room for the count line, which is shorter than this in every locale.
  const room = approvalContentLimit - 32;
  const preview = new Builder().add(
    heading(summary && capped(summary, cardSummaryLimit)),
  );
  let shown = 0;
  fill: for (const [
    index,
    { path, suffix, places, count },
  ] of sections.entries()) {
    const label = start(index, capped(path, cardPathLimit) + suffix);
    if (!places.length) {
      if (preview.text.length + label.length > room) break;
      preview.add(label);
      shown += count;
      continue;
    }
    for (const [position, parts] of places.entries()) {
      const next = (position ? '' : label) + '\n\n';
      const place = renderParts(parts);
      const left = room - preview.text.length - next.length;
      if (place.text.length <= left) {
        preview.add(next).append(place);
        shown++;
        continue;
      }
      // Only a first place longer than a card shows its start; any other
      // place that does not fit is counted.
      if (shown || place.text.length <= approvalContentLimit) break fill;
      preview
        .add(next)
        .append(renderParts(shortened(parts, left - c.fullInFile.length - 1)))
        .add('\n' + c.fullInFile);
      shown++;
    }
  }
  if (total > shown) preview.add('\n\n' + c.more(total - shown));
  return { description: full, preview: preview.done() };
}

/** Parts cut to the start of their text so that they fit in `length`. */
function shortened(parts: readonly Part[], length: number): Part[] {
  let left =
    length -
    parts.reduce(
      (sum, { prefix, suffix }) => sum + prefix.length + (suffix?.length ?? 0),
      0,
    ) -
    (parts.length - 1);
  // Share the room evenly, giving what a short part leaves to the others.
  const limits = new Map<Part, number>();
  const order = [...parts].sort((a, b) => a.text.length - b.text.length);
  for (const [index, part] of order.entries()) {
    const share = Math.floor(left / (order.length - index));
    const limit = Math.max(0, Math.min(part.text.length, share));
    limits.set(part, limit);
    left -= limit;
  }
  return parts.map((part) => ({
    ...part,
    text: opening(part.text, limits.get(part)!, part.prose),
  }));
}
