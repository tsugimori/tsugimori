/**
 * Shortens a rolling summary that is still over its limit by deleting whole
 * entries, so the saved summary never ends in half a sentence.
 *
 * The summary prompt does not define sections, so sections are found by
 * position and layout, never by their names: Markdown headings (`#`, a whole
 * bold line, or a non-item line ending in `:` or `：`) start a section, and a
 * summary without headings is split at blank lines. An entry is one line, or
 * an item with its indented continuation lines; inside a section, entries run
 * from oldest to newest. Deletion order:
 *
 * 1. Middle sections take turns losing their oldest entry, each keeping one.
 * 2. Middle sections are deleted whole, starting next to the last section.
 * 3. The last section loses its oldest entries, keeping its newest one.
 * 4. The first section loses entries from its end.
 */

interface Section {
  /** Each entry with its trailing blank lines. */
  entries: string[][];
  /** The heading and the blank lines before it. */
  head: string[];
}

const headingPattern =
  /^(?: {0,3}#{1,6}\s.*|\*\*[^*].*\*\*[:：]?|__[^_].*__[:：]?)$/u;
const itemPattern = /^\s*(?:[-*+•·‣▪]|\d+[.)、])\s/u;
const sentenceEnd = /[.!?。！？；;)）」』]/gu;

function isHeading(line: string) {
  if (headingPattern.test(line.trim())) return true;
  return (
    !/^\s/u.test(line) && !itemPattern.test(line) && /[:：]\s*$/u.test(line)
  );
}

function blank(line: string) {
  return !line.trim();
}

function indent(line: string) {
  return /^\s*/u.exec(line)![0].length;
}

/** Splits lines into entries; indented and blank lines stay with the entry above. */
function splitEntries(lines: string[]) {
  const entries: string[][] = [];
  for (const line of lines) {
    const current = entries.at(-1);
    if (current && (blank(line) || indent(line) > indent(current[0]!)))
      current.push(line);
    else entries.push([line]);
  }
  return entries;
}

function parse(text: string): Section[] {
  const lines = text.split('\n');
  const sections: Section[] = [];
  if (lines.some(isHeading)) {
    let current: Section = { head: [], entries: [] };
    let body: string[] = [];
    let gap: string[] = [];
    const close = () => {
      current.entries = splitEntries(body);
      if (current.head.length || current.entries.length) sections.push(current);
    };
    for (const line of lines) {
      if (blank(line)) {
        gap.push(line);
      } else if (isHeading(line)) {
        close();
        current = { head: [...gap, line], entries: [] };
        body = [];
        gap = [];
      } else {
        if (body.length) body.push(...gap);
        else current.head.push(...gap);
        body.push(line);
        gap = [];
      }
    }
    body.push(...gap);
    close();
    return sections;
  }
  let block: string[] = [];
  let gap: string[] = [];
  for (const line of lines) {
    if (blank(line)) {
      if (block.length) {
        sections.push({ head: gap, entries: splitEntries(block) });
        block = [];
        gap = [];
      }
      gap.push(line);
    } else {
      block.push(line);
    }
  }
  if (block.length) sections.push({ head: gap, entries: splitEntries(block) });
  return sections;
}

function render(sections: Section[]) {
  return sections
    .flatMap(({ entries, head }) => [...head, ...entries.flat()])
    .join('\n')
    .trim();
}

/** Ends the text at the last sentence end within the limit. */
function cutAtSentence(text: string, limit: number) {
  const head = text.slice(0, limit);
  let end = 0;
  for (const match of head.matchAll(sentenceEnd))
    end = match.index + match[0].length;
  const newline = head.lastIndexOf('\n');
  end = Math.max(end, newline);
  if (end > 0) return head.slice(0, end).trimEnd();
  return head.replace(/[\uD800-\uDBFF]$/u, '');
}

export function trimSummary(text: string, limit: number) {
  const sections = parse(text);
  let removed = 0;
  let current = render(sections);
  const fits = () => (current = render(sections)).length <= limit;
  const drop = (section: Section, index: number) => {
    section.entries.splice(index, 1);
    removed++;
  };
  if (fits()) return { text: current, removed };

  // A summary with one section is all latest state.
  const first = sections.length > 1 ? sections[0] : undefined;
  const last = sections.at(-1);
  const middle = sections.slice(1, -1);

  // 1. Middle sections take turns losing their oldest entry.
  for (;;) {
    const shrinking = middle.filter(({ entries }) => entries.length > 1);
    if (!shrinking.length) break;
    for (const section of shrinking) {
      drop(section, 0);
      if (fits()) return { text: current, removed };
    }
  }

  // 2. Middle sections go whole, starting next to the last section.
  for (const section of middle.slice().reverse()) {
    removed += section.entries.length;
    sections.splice(sections.indexOf(section), 1);
    if (fits()) return { text: current, removed };
  }

  // 3. The last section keeps its newest entry.
  while (last && last.entries.length > 1) {
    drop(last, 0);
    if (fits()) return { text: current, removed };
  }

  // 4. The first section loses entries from its end.
  while (first && first.entries.length) {
    drop(first, first.entries.length - 1);
    if (!first.entries.length) sections.shift();
    if (fits()) return { text: current, removed };
  }

  // Only one entry is left and it is still too long.
  return { text: cutAtSentence(current, limit), removed };
}
