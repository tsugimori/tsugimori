import { errorDetail } from '@tsugimori/plugin-sdk';

import { redactPairingCodes } from './inbound-message.ts';

const tokenPattern = /\bbot\d+:[\w-]+/g;

/**
 * Describes an error in full for logs and traces: message, cause chain and
 * stack, with secrets, Telegram bot tokens and pairing codes removed.
 */
export function describeError(error: unknown, redact = (text: string) => text) {
  return errorDetail(error, (text) =>
    redactPairingCodes(
      redact(
        text
          .replace(
            /https?:\/\/api\.telegram\.org\/[^\s<>"']*/gi,
            '<redacted URL>',
          )
          .replace(tokenPattern, 'bot<redacted>'),
      ),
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
