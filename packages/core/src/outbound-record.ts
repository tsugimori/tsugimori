import type {
  OutboundMessage,
  SendPart,
  SentEntity,
} from '@tsugimori/plugin-sdk';
import type { TraceSpan, TraceValue } from '@tsugimori/storage';
import type { Tracer } from '@tsugimori/trace';

import type { Logger } from './hooks.ts';

import { describeError, recordError } from './errors.ts';

/** One message of a send or edit, as the platform received it. */
export type SentPart = Pick<SendPart, 'entities' | 'messageId' | 'text'>;

interface RecordDependencies {
  /** Bot messages that /forgot deleted, whose later edits stay unrecorded. */
  forgotten?: ForgottenMessages;
  log: Logger;
  redact(text: string): string;
  trace: Tracer;
}

/**
 * The bot messages that /forgot deleted, kept in memory for as long as an
 * edit of them can still be running on the platform. An edit that ends after
 * the deletion then writes no record, so the deleted text, formatting and
 * buttons do not reach storage again.
 */
export class ForgottenMessages {
  readonly #until = new Map<string, number>();
  readonly #lifetimeMs: number;
  readonly #now: () => number;

  constructor(lifetimeMs = 10 * 60_000, now = Date.now) {
    this.#lifetimeMs = lifetimeMs;
    this.#now = now;
  }

  add(adapterId: string, chatId: string, messageIds: readonly string[]) {
    const now = this.#now();
    for (const [key, until] of this.#until)
      if (until <= now) this.#until.delete(key);
    for (const messageId of messageIds)
      this.#until.set(
        JSON.stringify([adapterId, chatId, messageId]),
        now + this.#lifetimeMs,
      );
  }

  has(adapterId: string, chatId: string, messageId: string) {
    const until = this.#until.get(
      JSON.stringify([adapterId, chatId, messageId]),
    );
    return until !== undefined && until > this.#now();
  }

  /** Whether an edit's record would show a message that /forgot deleted. */
  holds(
    { adapterId, chatId }: { adapterId: string; chatId: string },
    parts: readonly Pick<SentPart, 'messageId'>[],
  ) {
    return parts.some(({ messageId }) =>
      this.has(adapterId, chatId, messageId),
    );
  }
}

interface Recorded<T> {
  /** The button labels the message shows after the call. */
  buttons?: OutboundMessage['buttons'];
  /** The parts a failed call still delivered. */
  failed?(error: unknown): readonly SentPart[];
  /** The parts the call delivered. */
  sent(result: T): readonly SentPart[];
}

/**
 * Runs a send or edit inside an `outbound.send` or `outbound.edit` span and
 * adds what the chat shows to the span: each part's message ID, redacted
 * text and formatting, and the button labels. Recording never changes the
 * call's result: a record that cannot be made is logged and left out.
 */
export async function recordSent<T>(
  { forgotten, log, redact, trace }: RecordDependencies,
  name: 'outbound.edit' | 'outbound.send',
  attrs: TraceSpan['attrs'] & { adapterId: string; chatId: string },
  run: () => Promise<T>,
  recorded: Recorded<T>,
) {
  const span: TraceSpan['attrs'] = { ...attrs };
  const end = trace.begin(name, span);
  const add = (parts: readonly SentPart[]) =>
    Object.assign(
      span,
      recordedAttrs({ log, redact }, name, attrs, parts, recorded.buttons),
    );
  let result: T;
  try {
    result = await run();
  } catch (error) {
    try {
      const parts = recorded.failed?.(error) ?? [];
      if (parts.length) add(parts);
    } catch {
      // The span still records the failure.
    }
    recordError(span, error, redact);
    end('error');
    throw error;
  }
  try {
    const parts = recorded.sent(result);
    // An edit that ended after /forgot deleted its message leaves no record.
    if (name === 'outbound.edit' && forgotten?.holds(attrs, parts))
      return result;
    add(parts);
  } catch {
    // The call succeeded; only its record is incomplete.
  }
  end();
  return result;
}

/**
 * {@link sentAttrs}, or no attributes when the record cannot be made, such as
 * when the redactor fails. The failure is logged.
 */
export function recordedAttrs(
  { log, redact }: Pick<RecordDependencies, 'log' | 'redact'>,
  name: string,
  { adapterId, chatId }: { adapterId: string; chatId: string },
  parts: readonly SentPart[],
  buttons?: OutboundMessage['buttons'],
): TraceSpan['attrs'] {
  try {
    return sentAttrs(parts, buttons, redact);
  } catch (error) {
    log({
      level: 'warn',
      event: `${name}_record_failed`,
      adapterId,
      chatId,
      // The redactor itself failed: the error is the redactor's own.
      error: describeError(error),
    });
    return {};
  }
}

/**
 * The span attributes of what a send or edit put on the platform. Each part
 * keeps its formatting runs, or `not reported` when the adapter does not
 * report them.
 */
export function sentAttrs(
  parts: readonly SentPart[],
  buttons: OutboundMessage['buttons'],
  redact: (text: string) => string,
): TraceSpan['attrs'] {
  return {
    ...(parts[0] && { messageId: parts[0].messageId }),
    parts: parts.map(({ entities, messageId, text }) => ({
      messageId,
      ...redactSent(text, entities, redact),
    })),
    ...(buttons?.length && {
      buttons: buttons.map(({ label }) => redact(label)),
    }),
  };
}

/**
 * Redacts the secrets in a sent text and moves its formatting runs to the
 * same characters. A secret that crosses the edge of a run cannot keep the
 * runs, so the text is then redacted whole and `entities` says `redacted`.
 */
export function redactSent(
  text: string,
  entities: readonly SentEntity[] | undefined,
  redact: (text: string) => string,
): { entities: TraceValue; text: string } {
  const whole = redact(text);
  if (!entities) return { text: whole, entities: 'not reported' };
  const runs = (moved: readonly SentEntity[]) =>
    moved.map(({ url, ...entity }) => ({
      ...entity,
      ...(url !== undefined && { url: redact(url) }),
    }));
  if (whole === text || !entities.length)
    return { text: whole, entities: runs(entities) };
  const cuts = [
    ...new Set([
      0,
      text.length,
      ...entities.flatMap(({ length, offset }) => [offset, offset + length]),
    ]),
  ]
    .filter((cut) => cut >= 0 && cut <= text.length)
    .sort((a, b) => a - b);
  const at = new Map<number, number>();
  let output = '';
  for (const [index, cut] of cuts.entries()) {
    at.set(cut, output.length);
    const next = cuts[index + 1];
    if (next !== undefined) output += redact(text.slice(cut, next));
  }
  if (redact(output) !== output) return { text: whole, entities: 'redacted' };
  return {
    text: output,
    entities: runs(
      entities.map((entity) => {
        const offset = at.get(entity.offset) ?? 0;
        const end = at.get(entity.offset + entity.length) ?? offset;
        return { ...entity, offset, length: end - offset };
      }),
    ),
  };
}
