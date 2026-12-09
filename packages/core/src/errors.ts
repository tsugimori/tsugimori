import { errorDetail, plainSetupText } from '@tsugimori/plugin-sdk';

import { redactPairingCodes } from './inbound-message.ts';

const tokenPattern = /\bbot\d+:[\w-]+/g;

/**
 * Describes an error in full for logs and traces: message, cause chain and
 * stack, with secrets, Telegram bot tokens and pairing codes removed.
 */
export function describeError(error: unknown, redact = (text: string) => text) {
  return errorDetail(error, (text) => redactErrorText(text, redact));
}

/**
 * Adds a failed call's described error to its span attributes. A record
 * that cannot be made leaves the attributes as they are, so the call's own
 * failure stays the one that is thrown.
 */
export function recordError(
  attrs: Record<string, unknown>,
  error: unknown,
  redact?: (text: string) => string,
) {
  try {
    attrs.error = describeError(error, redact);
  } catch {
    // The span still records the failure through its status.
  }
}

/**
 * The error text that a failed tool call or job returns to the model: the
 * message followed by each cause's message and code, such as
 * `Web page download failed — caused by: getaddrinfo ENOTFOUND example.invalid (ENOTFOUND)`.
 * Secrets are removed as in `describeError`, and setupCode() marks from chat
 * message catalogs become plain text, since the model reads the text as is.
 * The stack stays in logs, tool records and traces.
 */
export function describeErrorForModel(
  error: Error,
  redact = (text: string) => text,
) {
  const seen = new Set<unknown>([error]);
  const describe = (value: unknown, depth: number): string => {
    if (seen.has(value)) return '[circular]';
    if (depth > maxCauseDepth) return '[more causes omitted]';
    if (typeof value === 'object' && value !== null) seen.add(value);
    if (!(value instanceof Error)) return plainText(value);
    const { code } = value as { code?: unknown };
    let text =
      (value.message || value.name) +
      (typeof code === 'string' || typeof code === 'number'
        ? ` (${code})`
        : '');
    if (value instanceof AggregateError && value.errors.length)
      text += ` [${value.errors
        .map((item: unknown, index) => `${index}: ${describe(item, depth + 1)}`)
        .join('; ')}]`;
    if (value.cause !== undefined)
      text += ` — caused by: ${describe(value.cause, depth + 1)}`;
    return text;
  };
  const text =
    error.cause === undefined
      ? error.message
      : `${error.message} — caused by: ${describe(error.cause, 1)}`;
  return redactErrorText(plainSetupText(text), redact);
}

const maxCauseDepth = 8;

function plainText(value: unknown) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

function redactErrorText(text: string, redact: (text: string) => string) {
  return redactPairingCodes(
    redact(
      text
        .replace(
          /https?:\/\/api\.telegram\.org\/[^\s<>"']*/gi,
          '<redacted URL>',
        )
        .replace(tokenPattern, 'bot<redacted>'),
    ),
  );
}

/** Returns the short first line of an error for task outcomes that chats can show. */
export function describeTaskError(
  error: unknown,
  redact?: (text: string) => string,
) {
  const text =
    error instanceof Error ? `${error.name}: ${error.message}` : error;
  return describeError(text, redact)
    .split(/[\r\n\u2028\u2029]/u, 1)[0]!
    .slice(0, 300);
}

/** Like `describeError`, and also removes sticker prompts, image data and file paths outside stack frames. */
export function describeStickerError(
  error: unknown,
  redact: (text: string) => string,
) {
  return describeError(error, (text) => {
    // A prompt can span lines, so everything after it up to the next stack frame is dropped.
    let inPrompt = false;
    return redact(text)
      .split('\n')
      .flatMap((line) => {
        if (/^\s+at /u.test(line)) {
          inPrompt = false;
          return [line];
        }
        if (inPrompt) return [];
        const prompt =
          /\b(?:Describe the first \d+ cells of this sticker sheet|Describe this sticker in one short English line)/u.exec(
            line,
          );
        if (prompt) {
          inPrompt = true;
          line = line.slice(0, prompt.index) + '[redacted prompt]';
        }
        return [
          line
            .replace(
              /\bdata:image\/[^\s"',)]+,[A-Za-z0-9+/_=%-]+|[A-Za-z0-9+/]{64,}={0,2}/gu,
              '[redacted image]',
            )
            .replace(
              /'(?:file:\/\/|\/|[a-z]:[\\/]|\\\\)[^']*'|"(?:file:\/\/|\/|[a-z]:[\\/]|\\\\)[^"]*"|(?:file:\/\/|\/|[a-z]:[\\/]|\\\\)[^\s"'`<>),;]+/giu,
              '[redacted path]',
            ),
        ];
      })
      .join('\n');
  });
}
