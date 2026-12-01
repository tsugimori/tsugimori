const textMentions =
  /@[\p{L}\p{N}_]+|(?:tg:\/\/user\?id=|teams:\/\/user\?id=|(?:https?:\/\/)?t\.me\/)[^\s<>()]*/giu;

export function containsMention(text: string) {
  return text.search(textMentions) !== -1;
}

export function textMentionMatches(text: string) {
  return text.match(textMentions) ?? [];
}

/** Link schemes that place a native user mention, such as `[Name](tg://user?id=1)`. */
export type MentionScheme = 'tg' | 'teams';

const mentionLinks: Record<MentionScheme, RegExp> = {
  tg: /\[([^[\]\r\n]+)\]\(tg:\/\/user\?id=([1-9]\d{0,19})\)/giu,
  teams:
    /\[([^[\]\r\n]+)\]\(teams:\/\/user\?id=(\d{1,3}(?::|%3A)[\w.:%-]{1,240})\)/giu,
};

export function* userMentionLinks(text: string, scheme: MentionScheme = 'tg') {
  for (const match of text.matchAll(mentionLinks[scheme])) {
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
