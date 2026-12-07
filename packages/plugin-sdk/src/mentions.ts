/**
 * Markdown link syntax that places a native user mention, such as
 * `[Name](tg://user?id=1)`. A platform factory declares it, and the gateway
 * applies only the syntax of the chat's own platform.
 */
export interface MentionSyntax {
  /** URL prefix before the user ID, such as `tg://user?id=`. */
  linkPrefix: string;
  /** Regular expression source for other URLs that notify a person, such as `(?:https?://)?t\.me/`. */
  otherLinks?: string;
  /** Regular expression source for one native user ID after the prefix. It may be percent-encoded. */
  userId: string;
}

export interface MentionLink {
  end: number;
  label: string;
  start: number;
  userId: string;
}

interface Patterns {
  link?: RegExp;
  mentions: RegExp;
}

// An @ right after a word character, '.', '-', '+' or '%' belongs to an email
// address or a user@host form such as `git@github.com:o/r.git`, not a mention.
const textMention = '(?<![\\p{L}\\p{N}\\p{M}_.+%-])@[\\p{L}\\p{N}_]+';
const plain: Patterns = { mentions: new RegExp(textMention, 'giu') };
const patterns = new WeakMap<MentionSyntax, Patterns>();

function escape(text: string) {
  return text.replaceAll(/[\\^$.*+?()[\]{}|/]/gu, '\\$&');
}

/**
 * Compile a mention syntax, throwing when a pattern is invalid. The gateway
 * calls it when a platform plugin registers, so a bad pattern rejects only
 * that plugin.
 */
export function compileMentionSyntax(syntax: MentionSyntax): void {
  compiled(syntax);
}

function compiled(syntax: MentionSyntax | undefined): Patterns {
  if (!syntax) return plain;
  const cached = patterns.get(syntax);
  if (cached) return cached;
  const { linkPrefix, otherLinks, userId } = syntax;
  const prefixes = [escape(linkPrefix), ...(otherLinks ? [otherLinks] : [])];
  const result = {
    mentions: new RegExp(
      [textMention, ...prefixes.map((p) => `(?:${p})[^\\s<>()]*`)].join('|'),
      'giu',
    ),
    link: new RegExp(
      `\\[([^[\\]\\r\\n]+)\\]\\(${escape(linkPrefix)}(${userId})\\)`,
      'giu',
    ),
  };
  patterns.set(syntax, result);
  return result;
}

/**
 * Whether text contains an `@name` or a mention link of the given platform
 * syntax. Without a syntax, only `@name` counts.
 */
export function containsMention(
  text: string,
  syntax: MentionSyntax | undefined,
) {
  return text.search(compiled(syntax).mentions) !== -1;
}

export function textMentionMatches(
  text: string,
  syntax: MentionSyntax | undefined,
) {
  return text.match(compiled(syntax).mentions) ?? [];
}

/** Markdown mention links of the given platform syntax, in text order. */
export function* userMentionLinks(
  text: string,
  syntax: MentionSyntax | undefined,
): Generator<MentionLink> {
  const { link } = compiled(syntax);
  if (!link) return;
  for (const match of text.matchAll(link)) {
    let userId = match[2]!;
    try {
      userId = decodeURIComponent(userId);
    } catch {
      continue;
    }
    yield {
      start: match.index,
      end: match.index + match[0].length,
      label: match[1]!,
      userId,
    };
  }
}
