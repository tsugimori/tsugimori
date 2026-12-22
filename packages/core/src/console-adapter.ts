import type {
  OutboundMessage,
  PlatformAdapter,
  PlatformCapabilities,
  SendReceipt,
} from '@tsugimori/plugin-sdk';

import { randomUUID } from 'node:crypto';

/** The prefix of the IDs of messages that are stored and shown in the admin console, but not on the platform. */
const consolePrefix = 'console-';

/** A new ID for a message that exists only in the admin console. */
export function consoleMessageId() {
  return consolePrefix + randomUUID();
}

/** Whether a stored message exists only in the admin console. */
export function isConsoleMessage(messageId: string | null | undefined) {
  return messageId?.startsWith(consolePrefix) === true;
}

/**
 * The adapter of a private turn the owner starts from the admin console as a
 * chat member. It keeps the platform's identity and text limits, but its
 * sends do not reach the platform: the reply and approval cards get a
 * console message ID, under which the gateway records them for the console,
 * and the turn shows no typing, reactions, buttons or progress messages. Only
 * `send.message` posts in the chat, through `platform`.
 */
export class ConsoleAdapter implements PlatformAdapter {
  readonly #inner: PlatformAdapter;

  constructor(inner: PlatformAdapter) {
    this.#inner = inner;
  }

  /** The platform adapter, for what the command explicitly posts in the chat. */
  get platform() {
    return this.#inner;
  }

  get id() {
    return this.#inner.id;
  }

  get kind() {
    return this.#inner.kind;
  }

  get botIdentity() {
    return this.#inner.botIdentity;
  }

  get capabilities(): PlatformCapabilities {
    const { maxTextLength, ownerReplyTriggers, richText } =
      this.#inner.capabilities;
    return {
      ...(maxTextLength !== undefined && { maxTextLength }),
      ...(ownerReplyTriggers !== undefined && { ownerReplyTriggers }),
      ...(richText !== undefined && { richText }),
      outboundPush: 'free',
      outboundRate: { minIntervalMs: 0 },
    };
  }

  get downloadAttachment(): PlatformAdapter['downloadAttachment'] {
    return this.#inner.downloadAttachment?.bind(this.#inner);
  }

  /** The caller records the message in the chat under the returned ID. */
  send(message: OutboundMessage): Promise<SendReceipt> {
    void message;
    return Promise.resolve({ messageId: consoleMessageId() });
  }

  /** The platform adapter starts and stops on its own. */
  start() {
    return Promise.resolve();
  }

  stop() {
    return Promise.resolve();
  }
}
