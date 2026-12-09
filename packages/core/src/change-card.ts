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
  /** Offset in the original text just after the last removed unit, or `start` for an insertion. */
  end: number;
  /** Text the change removes, in order. */
  removed: string;
  /** Offset in the original text where the place starts. */
  start: number;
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
  const offsets = [0];
  for (const unit of a) offsets.push(offsets.at(-1)! + unit.length);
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
      current = {
        anchor: a[anchor],
        added: '',
        removed: '',
        start: offsets[index]!,
        end: offsets[index]!,
      };
      hunks.push(current);
    }
    between = '';
    if (operation === 1) {
      current.removed += unit;
      index++;
      current.end = offsets[index]!;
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

/** A paragraph of the original text, from its first to its last visible character. */
interface Paragraph {
  end: number;
  start: number;
}

const paragraphStart = /^[ \t]*(?:[-*+]|\d+[.)]|#{1,6})[ \t]+/u;

/**
 * The paragraphs of a text: runs of lines between blank lines, where each
 * list item and heading starts a paragraph of its own.
 */
export function paragraphs(text: string): Paragraph[] {
  const found: Paragraph[] = [];
  let current: Paragraph | undefined;
  let offset = 0;
  for (const line of text.split('\n')) {
    const body = line.trim();
    if (!body) current = undefined;
    else {
      const start = offset + line.indexOf(body);
      const end = start + body.length;
      if (!current || paragraphStart.test(line)) {
        current = { start, end };
        found.push(current);
      } else current.end = end;
    }
    offset += line.length + 1;
  }
  return found;
}

/**
 * The paragraphs that show where a place is: the paragraph it changes, or,
 * when it replaces or inserts whole paragraphs, the ones before and after.
 */
function contextOf(hunk: ChangeHunk, found: readonly Paragraph[]) {
  const { start, end } = hunk;
  const around = (from: number, to: number) => {
    const before = found.findLastIndex((paragraph) => paragraph.end <= from);
    const after = found.findIndex((paragraph) => paragraph.start >= to);
    return [before, after].filter((index) => index >= 0);
  };
  if (!hunk.removed.trim()) {
    const inside = found.findIndex(
      (paragraph) =>
        paragraph.start <= start &&
        start <= paragraph.end &&
        (!hunk.added.includes('\n') ||
          (paragraph.start < start && start < paragraph.end)),
    );
    return inside >= 0 ? [inside] : around(start, start);
  }
  const touched = found.flatMap((paragraph, index) =>
    paragraph.start < end && start < paragraph.end ? [index] : [],
  );
  if (!touched.length) return [];
  const whole = touched.every(
    (index) => start <= found[index]!.start && found[index]!.end <= end,
  );
  return whole ? around(start, end) : touched;
}

interface Place {
  /** Indices of the paragraphs that show where the place is. */
  context: number[];
  parts: Part[];
}

interface Section {
  before?: string;
  count: number;
  found: Paragraph[];
  path: string;
  places: Place[];
  suffix: string;
}

/**
 * The card content for a content change: a summary line, then each file with
 * each changed place as its original and new text, the content of a new file,
 * or the path of a deleted one. When that does not fit on a card, the preview
 * stops between places and counts the rest; a first place that is longer than
 * a card by itself shows its start and points to the full content.
 *
 * With `context`, each place also lists the paragraphs of the original file
 * around it in a collapsible section after the places, and the places are
 * numbered. The card keeps the places it shows without context and adds the
 * numbers and context only when they fit; otherwise it points to the full
 * content, which always has them.
 */
export function changeCard({
  context = false,
  files,
  locale,
  noun,
  redact = (text) => text,
  summary: fullSummary,
}: {
  context?: boolean;
  files: readonly FileChange[];
  locale: Config['locale'];
  noun: ChangeNoun;
  /**
   * Hides secrets in the text the card shows. Places are found in the
   * original text and each shown string is redacted on its own.
   */
  redact?: (text: string) => string;
  summary?: string;
}): { description: ApprovalText; preview?: ApprovalText } {
  const summary = fullSummary && redact(fullSummary);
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

  // Sections built with a redaction; the cards also build them without one
  // to decide which places fit.
  const build = (redact: (text: string) => string) =>
    files.map(({ path, before, after }): Section => {
      const prose = isProse(path);
      const show = (text: string, markers: boolean) =>
        prose ? proseText(text, markers) : codeText(text);
      const plain = { path: redact(path), found: [], suffix: '' };
      if (after === undefined)
        return before === undefined
          ? { ...plain, suffix: c.unchanged, places: [], count: 0 }
          : { ...plain, suffix: c.deletedFile, places: [], count: 1 };
      if (before === undefined)
        return {
          ...plain,
          suffix: c.newFile,
          places: [
            { parts: [block(show(redact(after), true), prose)], context: [] },
          ],
          count: 1,
        };
      if (before === null)
        return {
          ...plain,
          places: [
            {
              parts: [
                field(c.before, c.notText, true),
                field(c.after, show(redact(after), true), prose),
              ],
              context: [],
            },
          ],
          count: 1,
        };
      const found = context ? paragraphs(before) : [];
      const places = changeHunks(before, after, prose).map((hunk): Place => {
        const place = (parts: Part[]) => ({
          parts,
          context: context ? contextOf(hunk, found) : [],
        });
        let removed = show(redact(hunk.removed), false);
        let added = show(redact(hunk.added), false);
        // Keep the markers when the change is only in a marker.
        if (removed === added) {
          removed = show(redact(hunk.removed), true);
          added = show(redact(hunk.added), true);
        }
        if (removed === added) {
          // A change only inside redacted text still shows as a place.
          if (show(hunk.removed, true) !== show(hunk.added, true))
            return place([
              field(c.before, removed, prose),
              {
                ...field(c.after, added, prose),
                suffix: c.redactedChange,
              },
            ]);
          return place([block('', true)]);
        }
        if (!hunk.removed.trim()) {
          const anchor = hunk.anchor && anchorText(redact(hunk.anchor), prose);
          return place([
            block(
              added,
              prose,
              (anchor ? c.addAfter(anchor) : c.addAtStart) + '\n',
            ),
          ]);
        }
        if (!hunk.added.trim())
          return place([field(c.removed, removed, prose)]);
        // Within one sentence, only inserting or only removing one run of text
        // shows that run and where it goes.
        const edit =
          prose &&
          changeUnits(removed, true).filter((unit) => unit.trim()).length ===
            1 &&
          changeUnits(added, true).filter((unit) => unit.trim()).length === 1
            ? sentenceEdit(removed, added)
            : undefined;
        if (edit?.added)
          return place([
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
          ]);
        if (edit)
          return place([
            {
              prefix: c.removed + m.separator,
              text: edit.run,
              suffix: edit.before
                ? c.removedBefore(edit.anchor)
                : c.removedAfter(edit.anchor),
              code: false,
              prose,
            },
          ]);
        return place([
          field(c.before, removed, prose),
          field(c.after, added, prose),
        ]);
      });
      return {
        path: redact(path),
        before,
        found,
        suffix: places.length ? '' : c.unchanged,
        places,
        count: places.length,
      };
    });
  const sections = build(redact);
  // Which places fit, and the count of the rest, are measured on the
  // original text, so redaction never changes them.
  const original = build((text) => text);
  const sizes = new Map(
    sections.flatMap(({ places }, index) =>
      places.map((place, position) => [
        place,
        renderParts(original[index]!.places[position]!.parts).text.length,
      ]),
    ),
  );

  // The places in order, numbered from 1 across files.
  const numbered = sections.flatMap(({ places }) => places);
  const numberOf = new Map(numbered.map((place, index) => [place, index + 1]));
  const withContext = numbered.some((place) => place.context.length);

  /**
   * The collapsible section for the given places: their paragraphs, one group
   * per run of places whose paragraphs overlap, labeled with their numbers.
   */
  const contextSection = (shown: ReadonlySet<Place>) => {
    const groups: {
      numbers: number[];
      paragraphs: Set<number>;
      section: Section;
    }[] = [];
    for (const section of sections)
      for (const place of section.places) {
        if (!shown.has(place) || !place.context.length) continue;
        const own = new Set(place.context);
        const group = groups.find(
          (candidate) =>
            candidate.section === section &&
            [...own].some((index) => candidate.paragraphs.has(index)),
        );
        if (group) {
          group.numbers.push(numberOf.get(place)!);
          for (const index of own) group.paragraphs.add(index);
        } else
          groups.push({
            numbers: [numberOf.get(place)!],
            paragraphs: own,
            section,
          });
      }
    if (!groups.length) return;
    const body = groups
      .map(({ numbers, paragraphs: indices, section }) => {
        const ordered = [...indices].sort((x, y) => x - y);
        let text = c.place(numbers);
        for (const [position, index] of ordered.entries()) {
          const paragraph = section.found[index]!;
          const previous = ordered[position - 1];
          // Paragraphs that are not next to each other leave a gap mark.
          text += position && previous !== index - 1 ? '\n…\n' : '\n';
          text += redact(section.before!.slice(paragraph.start, paragraph.end));
        }
        return text;
      })
      .join('\n\n');
    return body;
  };

  const start = (index: number, label: string) =>
    (index ? '\n\n' : '\n') + label;

  /** Pieces of a card in order: file labels and places with their text. */
  type Piece = { label: string } | { place: Place; text: ApprovalText };

  const render = (head: string, pieces: readonly Piece[], numbers: boolean) => {
    const builder = new Builder().add(head);
    for (const piece of pieces) {
      if ('label' in piece) builder.add(piece.label);
      else {
        builder.add('\n\n');
        if (numbers) builder.add(c.place([numberOf.get(piece.place)!]) + '\n');
        builder.append(piece.text);
      }
    }
    return builder;
  };
  /** The text with the collapsible context of the given places, if any. */
  const withSection = (
    builder: Builder,
    shown: ReadonlySet<Place>,
  ): ApprovalText | undefined => {
    const body = contextSection(shown);
    if (!body) return;
    builder.add('\n\n' + c.context + '\n');
    const offset = builder.text.length;
    builder.add(body);
    return { ...builder.done(), quotes: [{ offset, length: body.length }] };
  };

  const allPieces: Piece[] = sections.flatMap(
    ({ path, suffix, places }, index): Piece[] => [
      { label: start(index, path + suffix) },
      ...places.map((place) => ({ place, text: renderParts(place.parts) })),
    ],
  );
  const plainFull = render(heading(summary), allPieces, false).done();
  const originalFull = render(
    heading(fullSummary),
    original.flatMap(({ path, suffix, places }, index): Piece[] => [
      { label: start(index, path + suffix) },
      ...places.map((place) => ({ place, text: renderParts(place.parts) })),
    ]),
    false,
  ).done();
  // The full content numbers the places and lists all their context.
  const description =
    (withContext &&
      withSection(
        render(heading(summary), allPieces, true),
        new Set(numbered),
      )) ||
    plainFull;
  const fits = (text: ApprovalText) => text.text.length <= approvalContentLimit;

  // The card without numbers or context decides which places it shows.
  let pieces = allPieces;
  let more = '';
  if (!fits(originalFull)) {
    const total = sections.reduce((sum, { count }) => sum + count, 0);
    // Leave room for the count line, which is shorter than this in every locale.
    const room = approvalContentLimit - 32;
    const head = heading(summary && capped(summary, cardSummaryLimit));
    let length = heading(
      fullSummary && capped(fullSummary, cardSummaryLimit),
    ).length;
    pieces = [];
    let shown = 0;
    fill: for (const [
      index,
      { path, suffix, places, count },
    ] of sections.entries()) {
      const label = start(index, capped(path, cardPathLimit) + suffix);
      const labelLength = start(
        index,
        capped(original[index]!.path, cardPathLimit) + suffix,
      ).length;
      if (!places.length) {
        if (length + labelLength > room) break;
        pieces.push({ label });
        length += labelLength;
        shown += count;
        continue;
      }
      for (const [position, place] of places.entries()) {
        const next = (position ? 0 : labelLength) + 2;
        const text = renderParts(place.parts);
        const size = sizes.get(place)!;
        const left = room - length - next;
        if (!position) pieces.push({ label });
        if (size <= left) {
          pieces.push({ place, text });
          length += next + size;
          shown++;
          continue;
        }
        // Only a first place longer than a card shows its start; any other
        // place that does not fit is counted.
        if (shown || size <= approvalContentLimit) {
          if (!position) pieces.pop();
          break fill;
        }
        const cut = new Builder()
          .append(
            renderParts(shortened(place.parts, left - c.fullInFile.length - 1)),
          )
          .add('\n' + c.fullInFile)
          .done();
        pieces.push({ place, text: cut });
        length += next + cut.text.length;
        shown++;
      }
    }
    if (total > shown) more = '\n\n' + c.more(total - shown);
    const plain = render(head, pieces, false).add(more);
    if (!withContext) return { description, preview: plain.done() };
    return {
      description,
      preview: cardWithContext(head, pieces, plain),
    };
  }
  if (fits(description)) return { description };
  // Every place fits, measured on the original text, so the card lists them
  // all even when redaction made the text longer.
  if (!withContext) return { description, preview: description };
  // The places fit, but not with their numbers and context.
  return {
    description,
    preview: { ...plainFull, text: plainFull.text + '\n\n' + c.contextInFile },
  };

  /**
   * The card with numbers and context when they fit, or the plain card with a
   * line that points to the context in the full content.
   */
  function cardWithContext(
    head: string,
    shownPieces: readonly Piece[],
    plain: Builder,
  ) {
    const shown = new Set(
      shownPieces.flatMap((piece) => ('place' in piece ? [piece.place] : [])),
    );
    const card = withSection(render(head, shownPieces, true).add(more), shown);
    // Without context for the places shown, the card stays as it is.
    if (!card) return plain.done();
    if (fits(card)) return card;
    return plain.add('\n\n' + c.contextInFile).done();
  }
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
