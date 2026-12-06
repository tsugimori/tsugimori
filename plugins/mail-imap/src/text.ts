const namedEntities: Readonly<Record<string, string>> = {
  amp: '&',
  apos: "'",
  bull: '•',
  copy: '©',
  euro: '€',
  gt: '>',
  hellip: '…',
  laquo: '«',
  ldquo: '“',
  lsquo: '‘',
  lt: '<',
  mdash: '—',
  middot: '·',
  nbsp: ' ',
  ndash: '–',
  quot: '"',
  raquo: '»',
  rdquo: '”',
  reg: '®',
  rsquo: '’',
  shy: '',
  trade: '™',
  zwj: '',
  zwnj: '',
};

export function decodeEntities(text: string) {
  return text.replace(
    /&(#(?:x[0-9a-f]+|\d+)|[a-z]+);/gi,
    (entity: string, code: string) => {
      if (!code.startsWith('#'))
        return namedEntities[code.toLowerCase()] ?? entity;
      const hex = code[1]?.toLowerCase() === 'x';
      const point = Number.parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10);
      return point <= 0x10ffff && (point < 0xd800 || point > 0xdfff)
        ? String.fromCodePoint(point)
        : '�';
    },
  );
}

const invisible = /[­͏​-‍⁠﻿]/gu;

/** Readable text from an HTML mail body. Scripts, styles, and markup are removed. */
export function htmlToText(html: string) {
  return decodeEntities(
    html
      .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
      .replace(
        /<(head|script|style|template|noscript|title)(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>[\s\S]*?(?:<\/\1\s*>|$)/gi,
        '',
      )
      .replace(
        /<\/?(?:p|div|br|li|ul|ol|h[1-6]|tr|table|article|section|blockquote|center|hr)\b[^<>]*>/gi,
        '\n',
      )
      .replace(/<\/t[dh]\s*>/gi, ' ')
      .replace(/<(?=[!/?a-z])(?:[^<"'>]|"[^"]*"|'[^']*')*>/gi, ''),
  )
    .replace(invisible, '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function plainText(text: string) {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(invisible, '')
    .replace(/[^\S\n]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeQuotedPrintable(raw: Buffer) {
  const text = raw.toString('latin1').replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    const hex = char === '=' ? text.slice(index + 1, index + 3) : '';
    if (/^[0-9a-f]{2}$/i.test(hex)) {
      bytes.push(Number.parseInt(hex, 16));
      index += 2;
    } else bytes.push(char.charCodeAt(0) & 0xff);
  }
  return Buffer.from(bytes);
}

/** Decode a body part fetched without BINARY: remove the transfer encoding, then convert the charset. */
export function decodePart(raw: Buffer, encoding?: string, charset?: string) {
  const transfer = encoding?.toLowerCase();
  const bytes =
    transfer === 'base64'
      ? Buffer.from(
          raw.toString('latin1').replace(/[^A-Za-z0-9+/]/g, ''),
          'base64',
        )
      : transfer === 'quoted-printable'
        ? decodeQuotedPrintable(raw)
        : raw;
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(charset?.trim() || 'utf-8');
  } catch {
    decoder = new TextDecoder('utf-8');
  }
  return decoder.decode(bytes);
}

export interface MailLink {
  text?: string;
  url: string;
}

const maxLinks = 30;

function cleanUrl(value: string) {
  const url = URL.parse(decodeEntities(value.trim()));
  return url && (url.protocol === 'https:' || url.protocol === 'http:')
    ? url.href
    : undefined;
}

/** HTTP and HTTPS links in body order, with anchor text from HTML. */
export function extractLinks(html: string | undefined, text: string) {
  const links = new Map<string, MailLink>();
  const add = (url: string | undefined, label?: string) => {
    if (!url || links.size >= maxLinks) return;
    const existing = links.get(url);
    if (existing) {
      existing.text ??= label;
      return;
    }
    links.set(url, label ? { url, text: label } : { url });
  };
  if (html)
    for (const [, quoted, single, bare, body] of html
      .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
      .matchAll(
        /<a\b(?:[^<>"']|"[^"]*"|'[^']*')*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+))(?:[^<>"']|"[^"]*"|'[^']*')*>([\s\S]*?)(?:<\/a\s*>|(?=<a\b)|$)/gi,
      )) {
      const label = htmlToText(body ?? '')
        .replace(/\s+/g, ' ')
        .slice(0, 100);
      add(cleanUrl(quoted ?? single ?? bare ?? ''), label || undefined);
    }
  for (const [url] of text.matchAll(/\bhttps?:\/\/[^\s<>"'()[\]{}]+/gi))
    add(cleanUrl(url.replace(/[.,;:!?。，、）]+$/u, '')));
  return [...links.values()];
}

const codeKeywords =
  /verification|verify|confirmation|confirm|passcode|password|one[- ]time|security code|login code|sign[- ]in code|\bcode\b|\botp\b|\bpin\b|\b2fa\b|驗證|验证|認證|认证|認証|確認|확인|인증|校驗|校验|代碼|代码|コード|암호|動態密碼|动态密码/giu;
const codeCandidate =
  /(?<![\p{L}\p{N}_./@#&=?-])(?<!\d:)(\d{3}[ -]\d{3}|\d{4,8}|(?=[A-Z0-9-]*\d)(?=[A-Z0-9-]*[A-Z])[A-Z0-9]{2,5}-?[A-Z0-9]{2,5})(?![\p{L}\p{N}_/@-]|\.\d|,\d)/gu;
const maxCodes = 5;
const copyright = /©|\(c\)|copyright|all rights reserved|版權所有|版权所有/iu;

/** Likely one-time codes: short numbers or uppercase letter-digit tokens near code keywords. */
export function extractCodes(text: string) {
  const found = new Map<string, number>();
  for (const keyword of text.matchAll(codeKeywords)) {
    const start = Math.max(0, keyword.index - 80);
    const end = Math.min(text.length, keyword.index + keyword[0].length + 120);
    const window = text.slice(start, end);
    for (const candidate of window.matchAll(codeCandidate)) {
      const code = candidate[1]!;
      const compact = code.replace(/[ -]/g, '');
      if (compact.length < 4 || compact.length > 10) continue;
      // A year in a copyright footer is not a code; a year-like code elsewhere still counts.
      const yearLike = /^(?:19|20)\d{2}$/.test(code);
      if (yearLike && copyright.test(window)) continue;
      const position = start + candidate.index;
      // Rank year-like numbers after every other candidate.
      const distance =
        Math.abs(position - keyword.index) + (yearLike ? 1_000 : 0);
      const previous = found.get(code);
      if (previous === undefined || distance < previous)
        found.set(code, distance);
    }
  }
  return [...found]
    .sort((a, b) => a[1] - b[1])
    .slice(0, maxCodes)
    .map(([code]) => code);
}

export function truncate(text: string, limit: number) {
  if (text.length <= limit) return { text, truncated: false };
  const kept = text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '');
  return {
    text: `${kept}\n[… truncated ${text.length - kept.length} more characters]`,
    truncated: true,
  };
}

/**
 * Choose the readable body. A plain part that is only a stub ("view this mail
 * in a browser") loses to the HTML part, which senders often fill with the code.
 */
export function mailBody(
  subject: string,
  plain: string | undefined,
  html: string | undefined,
) {
  const plainBody = plain ? plainText(plain) : '';
  const htmlBody = html ? htmlToText(html) : '';
  const plainUseful = (text: string) =>
    extractCodes(text).length > 0 || /\bhttps?:\/\//i.test(text);
  const useHtml =
    Boolean(htmlBody) &&
    (!plainBody ||
      plainBody.length * 3 < htmlBody.length ||
      (!plainUseful(plainBody) && plainUseful(`${htmlBody} ${html ?? ''}`)));
  const text = useHtml ? htmlBody : plainBody;
  const all = [subject, plainBody, htmlBody].filter(Boolean).join('\n');
  return {
    text,
    codes: extractCodes(all),
    links: extractLinks(html, [plainBody, htmlBody].join('\n')),
  };
}

/**
 * Hide likely codes and numbers of four or more digits in a search snippet,
 * so a summary never carries a usable code. mail.read returns the full text.
 */
export function redactSnippet(text: string) {
  let result = text;
  for (const code of extractCodes(text))
    result = result.replaceAll(code, '[code]');
  // Four or more digits, also in groups such as 123 456 or 123-456.
  return result.replace(/\d(?:[ -]?\d){3,}/g, '[number]');
}
