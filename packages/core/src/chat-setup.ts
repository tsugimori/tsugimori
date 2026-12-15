import type { Auth } from '@tsugimori/auth';
import type {
  ChatRef,
  InboundMessage,
  MessageTarget,
  OutboundMessage,
  PlatformAdapter,
} from '@tsugimori/plugin-sdk';
import type { Store } from '@tsugimori/storage';
import type { Tracer } from '@tsugimori/trace';

import {
  chatSetupText,
  plainSetupText,
  setupCode,
  SetupError,
  untilAborted,
} from '@tsugimori/plugin-sdk';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import type { ChatChoices, ChoiceAddress } from './chat-choices.ts';
import type { Command } from './chat-commands.ts';
import type { Logger } from './hooks.ts';
import type { Outbound } from './outbound.ts';
import type { Runtime } from './runtime.ts';
import type { GuidedSetup, SetupIO, SetupRequest } from './setup.ts';

import { choiceLabel, choiceReply, supportsChoices } from './chat-choices.ts';
import { failureText } from './checks.ts';
import { describeError } from './errors.ts';
import { conversationId, ownerDirectMessage } from './outbound.ts';
import { pairingContact } from './pairing.ts';
import { loginTarget, SetupCancelled } from './setup.ts';
import { systemMessages } from './system-messages.ts';
import { reply } from './tasks.ts';
import { gatewayTimingDefaults } from './timing-defaults.ts';

interface Pending {
  /** The platform and chat that show the prompt and take the answer. */
  adapterId: string;
  chatId: string;
  messageId?: string;
  /** The chat where /setup runs, which can be on another platform than the prompt. */
  origin: string;
  originAdapterId: string;
  originUserId: string;
  respond(text: string): void;
  secret: boolean;
  /** Who answers the prompt, on the prompt's platform. */
  userId: string;
}

interface Running {
  adapterId: string;
  cancel: AbortController;
  chatId: string;
  current(): boolean;
  delegated: boolean;
  done: Promise<SetupCancelled | undefined>;
  finished?: boolean;
  /** The chat of the last secret prompt and who answers it there. */
  secretChat?: ChatRef & { userId: string };
  userId: string;
}

interface Dependencies {
  activateLogin: NonNullable<SetupIO['activateLogin']>;
  auth: Auth;
  /** How often a delegated setup checks that its operator still holds the grant. */
  authorizationCheckMs?: number;
  canCancel(chat: ChatRef, userId: string): boolean;
  choices: ChatChoices;
  log: Logger;
  outbound: Outbound;
  /**
   * The owner's DM for a private prompt raised by a request on `origin`: on
   * the primary platform, or on `origin` when `notifications.privatePlatform`
   * is `origin`, falling back in config order.
   */
  ownerRoute(origin: string):
    | {
        adapter: PlatformAdapter;
        address: { chatId: string; threadId?: string };
        ownerId: string;
      }
    | undefined;
  redact(text: string): string;
  runtime: Runtime;
  /** Sends a private setup code to the owner's DM, routed like {@link ownerRoute}. */
  sendOwnerSecret(
    text: string,
    target: string,
    origin: string,
  ): Promise<boolean>;
  setup: GuidedSetup;
  store: Store;
  trace: Tracer;
}

export class ChatSetup {
  readonly #deps: Dependencies;
  readonly #shutdown = new AbortController();
  #running?: Running;
  #pending?: Pending;
  readonly #cancelledSecretChats = new Map<string, number>();

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  async receive(
    adapter: PlatformAdapter,
    chat: ChatRef,
    message: InboundMessage,
    command?: Command['name'] | 'other-bot',
  ) {
    const { auth, store, trace } = this.#deps;
    const prompt = this.#pending;
    const owner = auth.isOwner({
      adapterId: adapter.id,
      userId: message.userId,
    });
    if (command === 'cancel') {
      const operator = !owner && this.#deps.canCancel(chat, message.userId);
      if ((owner || operator) && !message.edited)
        await trace.span(
          'trigger.command',
          {
            ...chat,
            command,
            ...(operator && { userId: message.userId, authority: 'operator' }),
          },
          () => this.#cancel(adapter, chat, message, owner),
        );
      return true;
    }
    // The prompt can be on another platform than the chat where /setup runs.
    const atPrompt =
      prompt?.adapterId === chat.adapterId && prompt.userId === message.userId;
    const atOrigin =
      prompt?.originAdapterId === chat.adapterId &&
      prompt.originUserId === message.userId;
    const eligible =
      command !== 'stop' &&
      prompt &&
      !this.#running?.cancel.signal.aborted &&
      command !== 'other-bot' &&
      command !== 'setup' &&
      this.#running?.current() &&
      (atPrompt || atOrigin);
    const linked =
      eligible &&
      atPrompt &&
      prompt.chatId === chat.chatId &&
      message.replyTo?.id !== undefined &&
      message.replyTo.id === prompt.messageId;
    const previouslySecret = store.isSetupSecret(chat, message.messageId);
    const privateReply = Boolean(
      message.replyTo?.id !== undefined &&
      store.isSetupSecret(chat, message.replyTo.id),
    );
    const lateSecret = this.#cancelledSecretChats.size
      ? this.#cancelledSecretChats.get(
          JSON.stringify([chat.adapterId, chat.chatId, message.userId]),
        )
      : undefined;
    const secret =
      previouslySecret ||
      privateReply ||
      Boolean(
        eligible &&
        prompt.secret &&
        ((atPrompt && prompt.chatId === chat.chatId) ||
          (atOrigin && prompt.origin === chat.chatId)) &&
        command !== 'sandbox' &&
        command !== 'status' &&
        command !== 'ingress',
      ) ||
      /\b(?:\d{5,}:[A-Za-z0-9_-]{25,}|sk-ant-[A-Za-z0-9_-]{20,})\b/.test(
        message.text,
      ) ||
      (lateSecret !== undefined &&
        Date.now() < lateSecret &&
        /^(?:[a-f\d]{32}|[A-Za-z\d+/_-]{80,}={0,2}|[A-Za-z\d._-]{8,}#[A-Za-z\d._-]+)$/i.test(
          message.text.trim(),
        ));
    if (secret) {
      store.markSetupSecret(chat, message.messageId);
      try {
        await adapter.deleteMessage?.(message);
      } catch (error) {
        this.#deps.log({
          level: 'warn',
          event: 'setup.secret_delete_failed',
          adapterId: adapter.id,
          error: describeError(error, this.#deps.redact),
        });
      }
    }
    const accepted =
      linked &&
      this.#pending === prompt &&
      !this.#running?.cancel.signal.aborted &&
      !message.edited &&
      !previouslySecret &&
      (prompt.secret ? message.chatKind === 'dm' : !secret);
    if (accepted) prompt.respond(message.text);
    else if (
      secret &&
      !privateReply &&
      eligible &&
      !message.edited &&
      !previouslySecret
    ) {
      const m = systemMessages(this.#deps.runtime.config.locale).setup;
      const text =
        message.chatKind === 'dm' ? m.replyPrivately : m.useDirectMessage;
      await this.#deps.outbound
        .sendNotice(adapter, reply(message, text), 'setup-notice')
        .catch((error: unknown) =>
          this.#deps.log({
            level: 'warn',
            event: 'setup.secret_feedback_failed',
            adapterId: adapter.id,
            error: describeError(error, this.#deps.redact),
          }),
        );
    }
    return Boolean(secret || linked);
  }

  async #cancel(
    adapter: PlatformAdapter,
    chat: ChatRef,
    message: InboundMessage,
    owner: boolean,
  ) {
    const { runtime, store } = this.#deps;
    const m = systemMessages(runtime.config.locale).setup;
    const run = this.#running;
    const pending = this.#pending;
    const inRun =
      run?.adapterId === adapter.id &&
      (run.userId === message.userId || (owner && run.delegated)) &&
      chat.chatId === run.chatId;
    // A secret prompt's DM, which can be on the primary platform, cancels too.
    const inSecretPrompt =
      pending?.secret &&
      pending.adapterId === adapter.id &&
      pending.chatId === chat.chatId &&
      pending.userId === message.userId &&
      message.chatKind === 'dm';
    if (
      !run ||
      run.finished ||
      run.cancel.signal.aborted ||
      !(inRun || inSecretPrompt)
    ) {
      await this.#deps.outbound.sendNotice(
        adapter,
        reply(message, m.idle),
        'setup-notice',
      );
      return;
    }
    if (pending?.messageId)
      store.markSetupSecret(
        { adapterId: pending.adapterId, chatId: pending.chatId },
        pending.messageId,
      );
    if (run.secretChat) {
      const now = Date.now();
      for (const [key, expires] of this.#cancelledSecretChats)
        if (expires <= now) this.#cancelledSecretChats.delete(key);
      for (const { adapterId, chatId, userId } of [run, run.secretChat])
        this.#cancelledSecretChats.set(
          JSON.stringify([adapterId, chatId, userId]),
          now + 10 * 60_000,
        );
    }
    this.#pending = undefined;
    run.cancel.abort();
    const cancelled = await run.done;
    // The run's own result can carry setup details, so only its kind is kept.
    await this.#deps.outbound.sendNotice(
      adapter,
      reply(message, cancelled?.message ?? m.idle),
      cancelled?.message === undefined ? 'setup-notice' : 'setup-result',
    );
  }

  async start(
    adapter: PlatformAdapter,
    message: InboundMessage,
    request: SetupRequest,
    replyChoice?: ChoiceAddress,
    delegated?: () => boolean,
  ) {
    const { auth, log, outbound, redact, runtime, setup, store, trace } =
      this.#deps;
    const { locale } = runtime.config;
    const { pairing, setup: m } = systemMessages(locale);
    const adapterId = adapter.id;
    const cancel = new AbortController();
    const signal = AbortSignal.any([this.#shutdown.signal, cancel.signal]);
    const actor = { adapterId, userId: message.userId };
    const initialOwners = auth.owners(adapterId);
    const authorized = () =>
      delegated
        ? isDeepStrictEqual(auth.owners(adapterId), initialOwners) &&
          delegated()
        : auth.isOwner(actor);
    const secrets = new Set<string>();
    const redactAnswers = (text: string) => {
      for (const secret of secrets)
        text = text.replaceAll(secret, '[redacted]');
      return text;
    };
    const errorText = (error: unknown) =>
      describeError(error, (text) => redact(redactAnswers(text)));
    const authorize = () => {
      signal.throwIfAborted();
      if (!authorized()) throw new SetupError(m.changedOwner);
    };
    const platform = () => {
      authorize();
      const current = runtime.getAdapter(adapterId);
      if (!current) throw new SetupError(m.changedOwner);
      return current;
    };
    const show = async (text: string, options?: { code?: string }) => {
      const current = platform();
      const outbound = {
        ...reply(message, ''),
        ...chatSetupText(
          options?.code
            ? `${redactAnswers(text)} ${setupCode(redactAnswers(options.code))}`
            : redactAnswers(text),
        ),
      };
      if (delegated && options?.code && message.chatKind !== 'dm') {
        if (
          !(await this.#deps.outbound.sendSecret(current, {
            ...outbound,
            chatId: message.userId,
            threadId: undefined,
            replyTo: undefined,
          }))
        )
          throw new SetupError(m.useDirectMessage);
      } else await current.send(choiceReply(current, outbound, replyChoice));
    };
    // Platforms that edit and delete their own messages keep the plan and the
    // current step in one status message, removed once the result is sent.
    let statusPlan: string | undefined;
    let statusStep: string | undefined;
    let statusNote: string | undefined;
    let statusMessage:
      { adapter: PlatformAdapter; target: MessageTarget } | undefined;
    const status = async (text: string, kind: 'plan' | 'step' | 'note') => {
      const current = platform();
      if (!current.editMessage || !current.deleteMessage) return show(text);
      if (kind === 'plan') [statusPlan, statusStep] = [text, undefined];
      if (kind === 'note') statusNote = redactAnswers(text);
      else statusNote = undefined;
      if (kind === 'step') statusStep = redactAnswers(text);
      const body = plainSetupText(
        [statusPlan, statusStep, statusNote].filter(Boolean).join('\n\n'),
      );
      if (statusMessage?.adapter === current)
        try {
          await current.editMessage(
            statusMessage.target,
            { text: body },
            signal,
          );
          return;
        } catch (error) {
          signal.throwIfAborted();
          log({
            level: 'warn',
            event: 'setup.status_edit_failed',
            adapterId,
            error: errorText(error),
          });
          await removeStatus();
        }
      const outbound = choiceReply(
        current,
        { ...reply(message, ''), text: body },
        replyChoice,
      );
      const receipt = await current.send(outbound);
      statusMessage = {
        adapter: current,
        target: {
          chatId: receipt.parts?.[0]?.chatId ?? outbound.chatId,
          messageId: receipt.messageId,
          threadId: outbound.threadId,
        },
      };
    };
    const removeStatus = async () => {
      const removed = statusMessage;
      statusMessage = undefined;
      if (!removed) return;
      try {
        await removed.adapter.deleteMessage!(
          removed.target,
          AbortSignal.timeout(5_000),
        );
      } catch (error) {
        log({
          level: 'warn',
          event: 'setup.status_delete_failed',
          adapterId,
          error: errorText(error),
        });
      }
    };
    if (this.#running) return false;
    const watch = delegated
      ? setInterval(() => {
          if (!authorized()) cancel.abort();
        }, this.#deps.authorizationCheckMs ?? gatewayTimingDefaults.delegatedSetupCheckMs)
      : undefined;
    watch?.unref();
    const origin = conversationId(message);
    const originName = (
      message.chatTitle ||
      (message.chatKind === 'dm' ? m.directMessage : origin)
    ).replace(/\s+/gu, ' ');
    let promptClosed: Promise<void> | undefined;
    let privateNotice: string | undefined;
    let setupTarget: { category: string; kind: string } = {
      category: 'unknown',
      kind: 'unknown',
    };
    // A setup error that wraps a cause, such as a failed login test, needs the cause recorded.
    const unexpected = (error: unknown) =>
      !(error instanceof SetupCancelled) &&
      (!(error instanceof SetupError) || error.cause !== undefined);
    const ownerAddress = (ownerId: string) =>
      ownerDirectMessage(store, adapterId, ownerId);
    let step: string = request.mode;
    let tracedError: unknown;
    /** Records the final result text of the run in the trace and the log. */
    const recordResult = (text: string, outcome: 'failed' | 'ok') => {
      const attrs = { outcome, message: this.#deps.redact(text) };
      trace.record('setup.result', {
        adapterId,
        ...setupTarget,
        step,
        ...attrs,
      });
      log({
        level: 'info',
        event: 'setup.result',
        adapterId,
        ...setupTarget,
        step,
        attrs,
      });
    };
    /** Shows the final result of the run and records the text the user saw. */
    const report = (text: string, outcome: 'failed' | 'ok') => {
      recordResult(text, outcome);
      return show(text);
    };
    const done: Promise<SetupCancelled | undefined> = (async () => {
      try {
        setupTarget =
          request.mode === 'login'
            ? loginTarget(runtime.config, request.id, locale)
            : { category: request.category, kind: request.kind };
        const result = await setup.run(request, {
          activateLogin: this.#deps.activateLogin,
          actor,
          authorize,
          delegated: Boolean(delegated),
          originAdapterId: adapterId,
          locale,
          show,
          status,
          signal: this.#shutdown.signal,
          cancelSignal: cancel.signal,
          record: (event, attrs) =>
            trace.record(event, { adapterId, ...attrs }),
          measure: (name, run) => {
            step = name;
            const attrs = {
              adapterId,
              ...setupTarget,
              step,
              error: null as string | null,
            };
            return trace.span('setup.step', attrs, async () => {
              try {
                return await run();
              } catch (error) {
                if (unexpected(error)) {
                  attrs.error = errorText(error);
                  tracedError = error;
                }
                throw error;
              }
            });
          },
          waitForAttach: async (id) => {
            const wait = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
            try {
              for (;;) {
                const adapter = runtime.getAdapter(id);
                if (adapter) return adapter;
                await delay(50, undefined, { signal: wait });
              }
            } catch (error) {
              if (signal.aborted) throw error;
            }
          },
          prompt: async ({ choices, secret = false, text }, progress) => {
            const closed = Promise.withResolvers<void>();
            promptClosed = closed.promise;
            const privatePrompt = secret && message.chatKind !== 'dm';
            // The owner's private prompt goes to the owner's DM like other
            // private owner cards; an operator's goes to their own DM here.
            const ownerPrompt =
              privatePrompt && !delegated && auth.isOwner(actor)
                ? this.#deps.ownerRoute(adapterId)
                : undefined;
            const dm =
              privatePrompt &&
              !ownerPrompt &&
              request.mode === 'add' &&
              request.category === 'plugin'
                ? ownerAddress(message.userId)
                : undefined;
            const address: Omit<OutboundMessage, 'text'> = ownerPrompt
              ? {
                  chatId: ownerPrompt.address.chatId,
                  threadId: ownerPrompt.address.threadId,
                }
              : privatePrompt
                ? {
                    chatId: dm?.chatId ?? message.userId,
                    threadId: dm?.threadId,
                  }
                : reply(message, '');
            const messages = systemMessages(locale).choices;
            const options = secret ? [] : (choices ?? []);
            const response = Promise.withResolvers<string>();
            let timeout: AbortSignal | undefined;
            let answered = false;
            let feedback: Promise<void> | undefined;
            let buttons: Awaited<ReturnType<ChatChoices['send']>> | undefined;
            const respond = (
              answer: string,
              finish = buttons?.finish,
              label?: string,
              nextReply?: ChoiceAddress,
            ) => {
              if (answered || signal.aborted || timeout?.aborted) return;
              answered = true;
              if (secret && answer.trim()) secrets.add(answer.trim());
              if (nextReply) replyChoice = nextReply;
              else if (finish) {
                const typed = answer.trim();
                const value =
                  !typed || typed === '-' ? 'default' : typed.toLowerCase();
                const choice = options.find((choice) => choice.value === value);
                const display =
                  label ??
                  (choice
                    ? choiceLabel(choice, locale)
                    : Array.from(typed.replace(/\s+/gu, ' '))
                        .slice(0, 120)
                        .join(''));
                feedback = finish(messages.answer(display), true);
              }
              response.resolve(answer);
            };
            const pending: Pending = {
              adapterId: ownerPrompt?.adapter.id ?? adapterId,
              chatId: privatePrompt ? conversationId(address) : origin,
              origin,
              originAdapterId: adapterId,
              originUserId: message.userId,
              secret,
              userId: ownerPrompt?.ownerId ?? message.userId,
              respond,
            };
            this.#pending = pending;
            if (secret && this.#running?.cancel === cancel)
              this.#running.secretChat = {
                adapterId: pending.adapterId,
                chatId: pending.chatId,
                userId: pending.userId,
              };
            try {
              // One notice per step, not one per secret question.
              if (privatePrompt && privateNotice !== progress) {
                privateNotice = progress;
                await status(
                  m.stepMessage(progress, m.sendingPrivately),
                  'note',
                );
              }
              signal.throwIfAborted();
              const originAdapter = platform();
              const current = ownerPrompt?.adapter ?? originAdapter;
              const inline =
                options.length > 0 &&
                options.length <=
                  (current.capabilities.maxInlineButtons ?? Infinity) &&
                supportsChoices(current);
              const prompt = choiceReply(
                current,
                {
                  ...address,
                  ...chatSetupText(
                    secret
                      ? `${redactAnswers(text)} ${m.reply}\n${m.origin(originName)}`
                      : [
                          `${redactAnswers(text)} ${m.reply}`,
                          ...(!inline && options.length
                            ? [
                                messages.values(
                                  options
                                    .map(({ value }) => setupCode(value))
                                    .join(' / '),
                                ),
                              ]
                            : []),
                        ].join('\n'),
                  ),
                },
                current === originAdapter ? replyChoice : undefined,
              );
              if (inline)
                buttons = await this.#deps.choices.send(
                  current,
                  prompt,
                  message.userId,
                  options,
                  (choice, finish, event) =>
                    respond(
                      choice.value,
                      finish,
                      choiceLabel(choice, locale),
                      current.updateChoices ? undefined : event,
                    ),
                  {
                    canChoose: authorized,
                    operator: Boolean(delegated),
                    active: () =>
                      this.#pending === pending &&
                      !answered &&
                      !signal.aborted &&
                      !timeout?.aborted,
                  },
                );
              const receipt = buttons?.address ?? (await current.send(prompt));
              if (buttons) pending.chatId = conversationId(buttons.address);
              // A cancellation can arrive before the platform returns the prompt ID.
              if (secret || cancel.signal.aborted)
                store.markSetupSecret(
                  { adapterId: pending.adapterId, chatId: pending.chatId },
                  receipt.messageId,
                );
              pending.messageId = receipt.messageId;
              timeout = AbortSignal.timeout(10 * 60_000);
              try {
                return await untilAborted(
                  AbortSignal.any([signal, timeout]),
                  () => response.promise,
                );
              } catch (error) {
                if (!timeout.aborted) throw error;
                throw new SetupError(m.expired);
              }
            } finally {
              if (this.#pending === pending) this.#pending = undefined;
              try {
                if (feedback) await feedback;
                else if (!answered)
                  await buttons?.finish(
                    signal.aborted ? messages.cancelled : messages.expired,
                    true,
                  );
              } finally {
                closed.resolve();
              }
            }
          },
        });
        if (this.#running?.cancel === cancel) this.#running.finished = true;
        if (cancel.signal.aborted) return;
        const finishText = (status?: string, pairingNote?: string) =>
          [status, result.summary, pairingNote].filter(Boolean).join('\n');
        if (result.category === 'ingress') {
          if (result.summary) await report(result.summary, 'ok');
          return;
        }
        if (result.category === 'plugin') {
          await report(result.summary ?? m.saved(result.id), 'ok');
          return;
        }
        const isPlatform = result.category === 'platform';
        const retry = isPlatform
          ? pairing.retryWhenRunning(result.id)
          : undefined;
        if (!result.enabled) {
          await report(finishText(m.disabled(result.id), retry), 'ok');
          return;
        }
        const attached = () =>
          result.category === 'agent'
            ? runtime.getAgent(result.id)
            : runtime.getAdapter(result.id);
        const saved = () => {
          const details = failureText(
            runtime.reports.filter(
              ({ target }) => target === `${result.category}/${result.id}`,
            ),
            locale,
          );
          return report(
            finishText(
              m.saved(result.id) + '\n' + (details || m.checkStatus),
              retry,
            ),
            'ok',
          );
        };
        const wait = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
        try {
          while (!attached()) await delay(50, undefined, { signal: wait });
        } catch (error) {
          if (signal.aborted) throw error;
          await saved();
          return;
        }
        const heading =
          result.summaryOnly && result.summary
            ? undefined
            : m.attached(result.id);
        const target = isPlatform ? runtime.getAdapter(result.id) : undefined;
        if (!target || auth.owners(result.id).length) {
          await report(finishText(heading), 'ok');
          return;
        }
        const link = await pairingContact(trace, target);
        const originAdapter = platform();
        const current = runtime.getAdapter(result.id);
        if (!current) {
          await saved();
          return;
        }
        if (auth.owners(result.id).length) {
          await report(finishText(heading), 'ok');
          return;
        }
        const code = auth.createPairingCode(result.id);
        const instructions = pairing.code(
          result.id,
          code,
          current === target ? link : undefined,
        );
        // The owner's own DM gets the code in place; elsewhere it goes to the owner privately.
        const direct = !delegated && message.chatKind === 'dm';
        const delivered = direct
          ? await outbound.sendSecret(
              originAdapter,
              choiceReply(
                originAdapter,
                {
                  ...reply(message, ''),
                  ...chatSetupText(finishText(heading, instructions)),
                },
                replyChoice,
              ),
            )
          : await this.#deps.sendOwnerSecret(
              instructions,
              'setup.pairing_code',
              adapterId,
            );
        // The pairing code stays out of the record.
        if (direct && delivered) recordResult(finishText(heading), 'ok');
        else
          await report(
            finishText(
              heading,
              delivered ? pairing.sentPrivately : pairing.sendFailed(result.id),
            ),
            'ok',
          );
      } catch (error) {
        if (error instanceof SetupCancelled) return error;
        if (!this.#shutdown.signal.aborted && !cancel.signal.aborted) {
          if (unexpected(error)) {
            const attrs = {
              adapterId,
              ...setupTarget,
              step,
              error: errorText(error),
            };
            log({
              level: error instanceof SetupError ? 'warn' : 'error',
              event: 'setup.failed',
              ...attrs,
            });
            if (tracedError !== error)
              trace.record('setup.step', attrs, 0, 'error');
          }
          const text = error instanceof SetupError ? error.message : m.failed;
          await report(text, 'failed').catch((failure: unknown) =>
            log({
              level: 'warn',
              event: 'setup.feedback_failed',
              adapterId,
              error: errorText(failure),
            }),
          );
        } else if (cancel.signal.aborted) {
          return new SetupCancelled(m.failed);
        }
      }
      return undefined;
    })().finally(async () => {
      if (watch) clearInterval(watch);
      await removeStatus();
      await promptClosed;
      this.#running = undefined;
    });
    this.#running = {
      adapterId,
      cancel,
      chatId: origin,
      current: authorized,
      delegated: Boolean(delegated),
      done,
      userId: message.userId,
    };
    return true;
  }

  async stop() {
    this.#shutdown.abort();
    await this.#running?.done;
  }

  revokeOperators() {
    const run = this.#running;
    if (run?.delegated && !run.finished && !run.current()) run.cancel.abort();
  }

  async detach(adapterId: string) {
    const run = this.#running;
    if (run?.adapterId !== adapterId) return;
    run.cancel.abort();
    await run.done;
  }
}
