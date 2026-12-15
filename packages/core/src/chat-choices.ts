import type { Config } from '@tsugimori/config';
import type {
  InboundMessage,
  OutboundMessage,
  PlatformAdapter,
  PlatformInboundEvent,
  PromptChoice,
  SendPart,
  SendReceipt,
} from '@tsugimori/plugin-sdk';
import type { Tracer } from '@tsugimori/trace';

import {
  renderCodeMarks,
  renderMarkdown,
  SendFailure,
} from '@tsugimori/plugin-sdk';
import { randomBytes } from 'node:crypto';

import type { Command } from './chat-commands.ts';
import type { Logger } from './hooks.ts';

import { describeError } from './errors.ts';
import {
  type ForgottenMessages,
  recordedAttrs,
  recordSent,
} from './outbound-record.ts';
import { conversationId, type Outbound } from './outbound.ts';
import { systemMessages } from './system-messages.ts';

type Callback = Extract<PlatformInboundEvent, { type: 'callback' }>;
export type ChoiceAddress = Pick<Callback, 'chatId' | 'messageId' | 'threadId'>;
/** Text for the finished choice message, plain or as chat Markdown. */
export type FinishText = string | Pick<OutboundMessage, 'format' | 'text'>;
type Finish = (text: FinishText, retainPrompt?: boolean) => Promise<void>;
export type ChoiceHandler = (
  choice: PromptChoice,
  finish: Finish,
  event: Callback,
) => void | Promise<void>;

interface Dependencies {
  /** Bot messages that /forgot deleted, whose later edits stay unrecorded. */
  forgotten?: ForgottenMessages;
  isOwner(adapter: PlatformAdapter, userId: string): boolean;
  locale(): Config['locale'];
  log: Logger;
  now?(): number;
  outbound: Pick<Outbound, 'recordNotice' | 'respondToApproval'>;
  /** Removes secrets from logged errors and from the recorded messages. */
  redact(text: string): string;
  trace: Tracer;
}

const prefix = 'choice:';
const lifetime = 10 * 60_000;

export function supportsChoices(adapter: PlatformAdapter) {
  return (
    adapter.capabilities.inlineButtons && Boolean(adapter.respondToApproval)
  );
}

export function choiceLabel(choice: PromptChoice, locale: Config['locale']) {
  return locale === 'zh-TW'
    ? (choice.localized?.[locale] ?? choice.label)
    : choice.label;
}

export function choiceReply(
  adapter: PlatformAdapter,
  message: OutboundMessage,
  choice?: ChoiceAddress,
): OutboundMessage {
  return !adapter.updateChoices &&
    choice?.chatId === message.chatId &&
    choice.threadId === message.threadId
    ? { ...message, replyTo: choice.messageId }
    : message;
}

interface PendingChoice {
  adapter: PlatformAdapter;
  /** Whether this sender may press the buttons. */
  allows(userId: string): boolean;
  canChoose(): boolean;
  choose(event: Callback): void | Promise<void>;
  finish: Finish;
  operator: boolean;
  ready: Promise<ChoiceAddress | undefined>;
}

export interface ChoiceReplacement {
  address: ChoiceAddress;
  fallback(): Promise<void>;
}

interface ChoiceOptions {
  active?(): boolean;
  canChoose?(): boolean;
  command?: Command['name'];
  deliver?(message: OutboundMessage): Promise<SendReceipt>;
  expires?: boolean;
  operator?: boolean;
  /** Any owner of the adapter may choose, not only the user it was sent for. */
  owners?: boolean;
  replace?: ChoiceReplacement;
}

interface LinkedReply {
  adapter: PlatformAdapter;
  allows(userId: string): boolean;
  claim(command: Command): Finish | undefined;
}

export class ChatChoices {
  readonly #deps: Dependencies;
  readonly #pending = new Map<string, PendingChoice>();
  readonly #replies = new Map<string, LinkedReply>();

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  async send(
    adapter: PlatformAdapter,
    message: OutboundMessage,
    userId: string,
    choices: readonly PromptChoice[],
    select: ChoiceHandler,
    {
      active = () => true,
      canChoose = () => this.#deps.isOwner(adapter, userId),
      command,
      deliver = (outbound) => this.#send(adapter, outbound),
      expires = false,
      operator = false,
      owners = false,
      replace,
    }: ChoiceOptions = {},
  ) {
    const allows = (sender: string) =>
      sender === userId || (owners && this.#deps.isOwner(adapter, sender));
    message = renderCodeMarks(message);
    const now = this.#deps.now ?? Date.now;
    const deadline = expires ? now() + lifetime : Infinity;
    const current = () => now() < deadline && canChoose() && active();
    const locale = this.#deps.locale();
    const m = systemMessages(locale).choices;
    const ready = Promise.withResolvers<ChoiceAddress | undefined>();
    let finished = false;
    let replyKey: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const buttons = choices.map((choice) => ({
      id: prefix + randomBytes(12).toString('hex'),
      label: choiceLabel(choice, locale),
      choice,
    }));
    const deactivate = () => {
      clearTimeout(timer);
      for (const { id } of buttons) this.#pending.delete(id);
      if (replyKey) {
        this.#replies.delete(replyKey);
        replyKey = undefined;
      }
    };
    const finish: Finish = async (text, retainPrompt) => {
      if (finished) return;
      finished = true;
      deactivate();
      const address = await ready.promise;
      if (!address) return;
      if (typeof text !== 'string' && text.format === 'markdown') {
        // Keep formatting such as inline code where the platform edits it in place.
        if (
          !retainPrompt &&
          (await this.#update(
            adapter,
            { ...message, ...text, entities: undefined, buttons: [] },
            address,
          ))
        )
          return;
        text = renderMarkdown(text.text, new Map(), false).text;
      }
      await this.#feedback(adapter, address, {
        decisionText: typeof text === 'string' ? text : text.text,
        prompt: retainPrompt
          ? message.format === 'markdown'
            ? renderMarkdown(message.text, new Map(), false).text
            : message.text
          : undefined,
        notice: '',
      });
    };
    for (const { id, choice } of buttons) {
      this.#pending.set(id, {
        adapter,
        allows,
        canChoose: current,
        ready: ready.promise,
        finish,
        operator,
        choose: (event) => {
          deactivate();
          return select(choice, finish, event);
        },
      });
    }
    try {
      const outbound = {
        ...message,
        buttons: buttons.map(({ id, label }) => ({ id, label })),
      };
      let address =
        replace && (await this.#update(adapter, outbound, replace.address));
      if (!address) {
        if (adapter.updateChoices) await replace?.fallback();
        const receipt = await deliver(
          choiceReply(adapter, outbound, replace?.address),
        );
        const delivered = receipt.parts?.find(
          ({ messageId }) => messageId === receipt.messageId,
        );
        address = {
          chatId: delivered?.chatId ?? message.chatId,
          threadId:
            delivered?.chatId === undefined ? message.threadId : undefined,
          messageId: receipt.messageId,
        };
      }
      if (command && !finished) {
        replyKey = this.#replyKey(adapter, address);
        this.#replies.set(replyKey, {
          adapter,
          allows,
          claim: (typed) => {
            if (
              !current() ||
              typed.name !== command ||
              !choices.some(({ value }) => value === typed.args)
            )
              return;
            deactivate();
            return finish;
          },
        });
      }
      ready.resolve(address);
      if (expires && !finished) {
        timer = setTimeout(() => void finish(m.expired, true), lifetime);
        timer.unref();
      }
      return { address, finish };
    } catch (error) {
      deactivate();
      ready.resolve(undefined);
      throw error;
    }
  }

  claimReply(
    adapter: PlatformAdapter,
    message: InboundMessage,
    command: Command,
  ) {
    if (message.replyTo?.id === undefined || !command.args) return;
    const reply = this.#replies.get(
      this.#replyKey(adapter, {
        chatId: message.chatId,
        threadId: message.threadId,
        messageId: message.replyTo.id,
      }),
    );
    if (reply?.adapter === adapter && reply.allows(message.userId))
      return reply.claim(command);
  }

  async receive(adapter: PlatformAdapter, event: Callback, moved: boolean) {
    if (!event.callbackId.startsWith(prefix)) return false;
    const pending = this.#pending.get(event.callbackId);
    const { userId, queryId } = event;
    const address =
      !moved &&
      pending?.adapter === adapter &&
      pending.allows(userId) &&
      pending.canChoose()
        ? await pending.ready
        : undefined;
    const m = systemMessages(this.#deps.locale()).choices;
    if (
      !pending ||
      !address ||
      address.messageId !== event.messageId ||
      address.chatId !== event.chatId ||
      address.threadId !== event.threadId ||
      this.#pending.get(event.callbackId) !== pending ||
      !pending.canChoose()
    ) {
      if (queryId)
        await this.#feedback(adapter, event, {
          queryId,
          notice: m.unavailable,
        });
      return true;
    }
    const answer = queryId
      ? this.#feedback(adapter, address, { queryId, notice: '' })
      : undefined;
    try {
      await this.#deps.trace.span(
        'choice.select',
        {
          adapterId: adapter.id,
          chatId: conversationId(event),
          callbackId: event.callbackId,
          userId,
        },
        () => pending.choose(event),
      );
    } catch (error) {
      this.#deps.log({
        level: 'error',
        event: 'choice.action_failed',
        adapterId: adapter.id,
        error: describeError(error, this.#deps.redact),
      });
      await pending.finish(m.failed, true);
    }
    await answer;
    return true;
  }

  revokeOperators() {
    const text = systemMessages(this.#deps.locale()).choices.unavailable;
    for (const choice of this.#pending.values())
      if (choice.operator && !choice.canChoose())
        void choice.finish(text, true);
  }

  async stop() {
    if (!this.#pending.size) return;
    const finishes = new Set(
      [...this.#pending.values()].map(({ finish }) => finish),
    );
    const text = systemMessages(this.#deps.locale()).choices.expired;
    await Promise.all([...finishes].map((finish) => finish(text, true)));
  }

  #replyKey(
    adapter: PlatformAdapter,
    { chatId, threadId, messageId }: ChoiceAddress,
  ) {
    return JSON.stringify([adapter.id, chatId, threadId, messageId]);
  }

  /**
   * Sends a menu straight to the platform, outside the chat history, and
   * records it as a notice. A menu keeps only its kind: its text and the
   * results it is edited to show come from each command.
   */
  async #send(adapter: PlatformAdapter, message: OutboundMessage) {
    const receipt = await recordSent(
      this.#deps,
      'outbound.send',
      {
        adapterId: adapter.id,
        chatId: conversationId(message),
        taskId: null,
      },
      () => adapter.send(message),
      {
        buttons: message.buttons,
        failed: (error) => (error instanceof SendFailure ? error.parts : []),
        sent: (receipt) =>
          receipt.parts?.length
            ? receipt.parts
            : [{ messageId: receipt.messageId, text: message.text }],
      },
    );
    const parts: readonly Pick<SendPart, 'chatId' | 'messageId'>[] = receipt
      .parts?.length
      ? receipt.parts
      : [receipt];
    this.#deps.outbound.recordNotice(
      adapter.id,
      parts.map(({ chatId, messageId }) =>
        chatId === undefined
          ? { chatId: message.chatId, threadId: message.threadId, messageId }
          : { chatId, messageId },
      ),
      'menu',
    );
    return receipt;
  }

  async #feedback(
    adapter: PlatformAdapter,
    { chatId, messageId, threadId }: ChoiceAddress,
    feedback: {
      decisionText?: string;
      notice: string;
      prompt?: string;
      queryId?: string;
    },
  ) {
    const attrs = {
      adapterId: adapter.id,
      chatId: conversationId({ chatId, threadId }),
    };
    try {
      const shown = await this.#deps.trace.span('choice.feedback', attrs, () =>
        this.#deps.outbound.respondToApproval(adapter, {
          chatId,
          ...(threadId !== undefined && { threadId }),
          messageId,
          ...feedback,
        }),
      );
      // An adapter that edited the message reports what it now shows,
      // unless /forgot deleted the message in the meantime.
      if (shown && !this.#deps.forgotten?.holds(attrs, [{ messageId }]))
        this.#deps.trace.record('outbound.edit', {
          ...attrs,
          ...recordedAttrs(this.#deps, 'outbound.edit', attrs, [
            { messageId, ...shown },
          ]),
        });
    } catch (error) {
      this.#deps.log({
        level: 'warn',
        event: 'choice.feedback_failed',
        adapterId: adapter.id,
        error: describeError(error, this.#deps.redact),
      });
    }
  }

  async #update(
    adapter: PlatformAdapter,
    {
      buttons,
      entities,
      format,
      mentions,
      parseTextMentions,
      text,
    }: OutboundMessage & {
      buttons: NonNullable<OutboundMessage['buttons']>;
    },
    { chatId, messageId, threadId }: ChoiceAddress,
  ) {
    const updateChoices = adapter.updateChoices?.bind(adapter);
    if (!updateChoices) return;
    const attrs = {
      adapterId: adapter.id,
      chatId: conversationId({ chatId, threadId }),
    };
    try {
      await this.#deps.trace.span('choice.update', attrs, () =>
        recordSent(
          this.#deps,
          'outbound.edit',
          attrs,
          () =>
            updateChoices({
              chatId,
              messageId,
              threadId,
              text,
              buttons,
              format,
              entities,
              mentions,
              parseTextMentions,
            }),
          {
            buttons,
            sent: (shown) => [{ messageId, ...(shown ?? { text }) }],
          },
        ),
      );
      return { chatId, messageId, threadId };
    } catch (error) {
      this.#deps.log({
        level: 'warn',
        event: 'choice.update_failed',
        adapterId: adapter.id,
        error: describeError(error, this.#deps.redact),
      });
    }
  }
}
