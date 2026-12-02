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
} from '@tsugimori/plugin-sdk';
import { setTimeout as delay } from 'node:timers/promises';

import type { ChatChoices, ChoiceAddress } from './chat-choices.ts';
import type { Command } from './chat-commands.ts';
import type { Logger } from './hooks.ts';
import type { Outbound } from './outbound.ts';
import type { Runtime } from './runtime.ts';
import type { GuidedSetup, SetupIO, SetupRequest } from './setup.ts';

import { untilAborted } from './abort.ts';
import { approvalMessages } from './approval-messages.ts';
import { choiceLabel, choiceReply, supportsChoices } from './chat-choices.ts';
import { failureText } from './checks.ts';
import { describeError } from './errors.ts';
import { conversationId } from './outbound.ts';
import { pairingContact } from './pairing.ts';
import { loginTarget, SetupCancelled } from './setup.ts';
import { systemMessages } from './system-messages.ts';
import { reply } from './tasks.ts';

interface Pending {
  adapterId: string;
  chatId: string;
  messageId?: string;
  origin: string;
  respond(text: string): void;
  secret: boolean;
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
  secretChatId?: string;
  userId: string;
}

interface Dependencies {
  activateLogin: NonNullable<SetupIO['activateLogin']>;
  auth: Auth;
  canCancel(chat: ChatRef, userId: string): boolean;
  choices: ChatChoices;
  log: Logger;
  outbound: Outbound;
  redact(text: string): string;
  runtime: Runtime;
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
      if ((owner || operator) && !message.edited && !message.botMessage)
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
    const eligible =
      (!message.botMessage || command === undefined) &&
      command !== 'stop' &&
      prompt &&
      !this.#running?.cancel.signal.aborted &&
      command !== 'other-bot' &&
      command !== 'pair' &&
      this.#running?.current() &&
      prompt.adapterId === chat.adapterId &&
      prompt.userId === message.userId;
    const linked =
      eligible &&
      prompt.chatId === chat.chatId &&
      message.replyTo &&
      message.replyTo.id === prompt.messageId;
    const previouslySecret = store.isSetupSecret(chat, message.messageId);
    const privateReply = Boolean(
      message.replyTo && store.isSetupSecret(chat, message.replyTo.id),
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
        (prompt.chatId === chat.chatId || prompt.origin === chat.chatId) &&
        command !== 'add' &&
        command !== 'login' &&
        command !== 'remove' &&
        command !== 'status' &&
        command !== 'webhook',
      ) ||
      /\b(?:\d{5,}:[A-Za-z0-9_-]{25,}|sk-ant-oat[A-Za-z0-9_-]{20,})\b/.test(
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
      } catch {
        this.#deps.log({
          level: 'warn',
          event: 'setup.secret_delete_failed',
          adapterId: adapter.id,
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
      await adapter.send(reply(message, text)).catch(() =>
        this.#deps.log({
          level: 'warn',
          event: 'setup.secret_feedback_failed',
          adapterId: adapter.id,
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
    if (
      !run ||
      run.finished ||
      run.cancel.signal.aborted ||
      run.adapterId !== adapter.id ||
      (run.userId !== message.userId && !(owner && run.delegated)) ||
      (chat.chatId !== run.chatId &&
        !(
          pending?.secret &&
          pending.chatId === chat.chatId &&
          message.chatKind === 'dm'
        ))
    ) {
      await adapter.send(reply(message, m.idle));
      return;
    }
    if (pending?.messageId)
      store.markSetupSecret(
        { adapterId: adapter.id, chatId: pending.chatId },
        pending.messageId,
      );
    if (run.secretChatId) {
      const now = Date.now();
      for (const [key, expires] of this.#cancelledSecretChats)
        if (expires <= now) this.#cancelledSecretChats.delete(key);
      for (const chatId of [run.chatId, run.secretChatId])
        this.#cancelledSecretChats.set(
          JSON.stringify([adapter.id, chatId, run.userId]),
          now + 10 * 60_000,
        );
    }
    this.#pending = undefined;
    run.cancel.abort();
    const cancelled = await run.done;
    await adapter.send(reply(message, cancelled?.message ?? m.idle));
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
    const initialOwner = auth.owner(adapterId);
    const authorized = () =>
      delegated
        ? auth.owner(adapterId) === initialOwner && delegated()
        : auth.isOwner(actor);
    const secrets = new Set<string>();
    const redactAnswers = (text: string) => {
      for (const secret of secrets)
        text = text.replaceAll(secret, '[redacted]');
      return text;
    };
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
          await current.editMessage(statusMessage.target, body, signal);
          return;
        } catch {
          signal.throwIfAborted();
          log({ level: 'warn', event: 'setup.status_edit_failed', adapterId });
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
      } catch {
        log({ level: 'warn', event: 'setup.status_delete_failed', adapterId });
      }
    };
    if (this.#running) return false;
    const watch = delegated
      ? setInterval(() => {
          if (!authorized()) cancel.abort();
        }, 1_000)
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
    const errorText = (error: unknown) =>
      describeError(error, (text) => redact(redactAnswers(text)));
    const ownerAddress = (ownerId: string) =>
      [
        ownerId,
        ...store
          .listChats()
          .filter((chat) => chat.adapterId === adapterId && chat.kind === 'dm')
          .map(({ chatId }) => chatId),
      ]
        .map((chatId) => store.deliveryAddress({ adapterId, chatId }))
        .find(
          (address) => address?.kind === 'dm' && address.userId === ownerId,
        );
    const approveSave: NonNullable<SetupIO['approveSave']> = async (
      approval,
      setupSignal,
    ) => {
      const current = platform();
      const ownerId = auth.owner(adapterId);
      if (!ownerId) throw new SetupError(m.ownerStep);
      const choiceMessages = systemMessages(locale).choices;
      const { pendingReply, outcomes } = approvalMessages(locale);
      const answer = Promise.withResolvers<boolean>();
      const expiresAt = Date.now() + 10 * 60_000;
      const expiry = new AbortController();
      const wait = AbortSignal.any([setupSignal, expiry.signal]);
      const canChoose = () =>
        !wait.aborted &&
        Date.now() < expiresAt &&
        authorized() &&
        auth.isOwner({ adapterId, userId: ownerId }) &&
        runtime.getAdapter(adapterId) === current;
      const select = (approve: boolean) => {
        if (!canChoose()) return;
        answer.resolve(approve);
      };
      const ownerDm = ownerAddress(ownerId);
      const source = { chatId: message.chatId, threadId: message.threadId };
      const identity = (name: string | undefined) =>
        name && redactAnswers(name).replace(/\s+/gu, ' ').trim().slice(0, 250);
      const signedIn =
        identity(approval.account?.signedIn) || m.accountUnavailable;
      const previous = identity(approval.account?.current);
      const text = [
        m.approveSetup(approval.id, redactAnswers(approval.steps.join(' · '))),
        previous && previous !== signedIn
          ? m.approveSwitch(previous, signedIn)
          : m.approveAccount(signedIn),
        ...(approval.ownerId
          ? [m.approveOwner(redactAnswers(approval.ownerId))]
          : []),
        m.approveReply,
      ].join('\n');
      let pending: Pending | undefined;
      let buttons: Awaited<ReturnType<ChatChoices['send']>> | undefined;
      let feedback = choiceMessages.cancelled;
      const deliver = async (target: typeof source) => {
        wait.throwIfAborted();
        const card: OutboundMessage = {
          ...target,
          text,
          parseTextMentions: false,
        };
        const sent = supportsChoices(current)
          ? await this.#deps.choices.send(
              current,
              card,
              ownerId,
              [
                { label: m.approveSave, value: 'yes' },
                { label: m.declineSave, value: 'no' },
              ],
              ({ value }) => select(value === 'yes'),
              { canChoose, operator: true },
            )
          : undefined;
        if (wait.aborted) {
          await sent?.finish(
            expiry.signal.aborted ? choiceMessages.expired : feedback,
            true,
          );
          return;
        }
        buttons = sent;
        const receipt = sent?.address ?? (await current.send(card));
        if (wait.aborted) return;
        pending = {
          adapterId,
          chatId: conversationId('chatId' in receipt ? receipt : target),
          origin,
          messageId: receipt.messageId,
          respond(text) {
            const value = text.trim().toLowerCase();
            if (value === 'yes' || value === 'no') select(value === 'yes');
          },
          secret: false,
          userId: ownerId,
        };
        this.#pending = pending;
        return pending;
      };
      const timer = setTimeout(() => expiry.abort(), expiresAt - Date.now());
      timer.unref();
      try {
        const posted = await untilAborted(wait, async () => {
          if (ownerDm) {
            try {
              return await deliver({
                chatId: ownerDm.chatId,
                threadId: ownerDm.threadId,
              });
            } catch {
              wait.throwIfAborted();
            }
          }
          return deliver(source);
        });
        if (posted) {
          void this.#deps.outbound.reactToApproval(
            current,
            {
              adapterId,
              chatId: origin,
              id: JSON.stringify([
                'setup',
                adapterId,
                origin,
                message.messageId,
              ]),
              sourceMessageId: message.messageId,
            },
            'pending',
          );
          if (posted.chatId !== origin)
            await untilAborted(wait, () => show(pendingReply)).catch(() => {
              wait.throwIfAborted();
              log({
                level: 'warn',
                event: 'setup.pending_reply_failed',
                adapterId,
              });
            });
        }
        const approved = await untilAborted(wait, () => answer.promise);
        if (!canChoose()) throw new SetupError(m.changedOwner);
        trace.record(
          'setup.approval',
          {
            adapterId,
            chatId: origin,
            userId: ownerId,
            instanceId: approval.id,
            approved,
          },
          0,
        );
        feedback = approved ? m.setupApproved : m.setupDeclined;
        if (!approved) throw new SetupError(outcomes.denied);
      } catch (error) {
        if (expiry.signal.aborted) {
          feedback = choiceMessages.expired;
          throw new SetupError(outcomes.expired);
        }
        throw error;
      } finally {
        clearTimeout(timer);
        if (pending && this.#pending === pending) this.#pending = undefined;
        await buttons?.finish(feedback, true);
      }
    };
    let step: string = request.mode;
    let tracedError: unknown;
    const done: Promise<SetupCancelled | undefined> = (async () => {
      try {
        setupTarget =
          request.mode === 'login'
            ? loginTarget(runtime.config, request.id, locale)
            : { category: request.category, kind: request.kind };
        const result = await setup.run(request, {
          activateLogin: this.#deps.activateLogin,
          actor,
          approveSave,
          authorize,
          delegated: Boolean(delegated),
          originAdapterId: adapterId,
          locale,
          show,
          status,
          signal: this.#shutdown.signal,
          cancelSignal: cancel.signal,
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
                if (
                  !(error instanceof SetupError) &&
                  !(error instanceof SetupCancelled)
                ) {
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
              while (!runtime.getAdapter(id))
                await delay(50, undefined, { signal: wait });
            } catch (error) {
              if (signal.aborted) throw error;
            }
          },
          prompt: async ({ choices, secret = false, text }, progress) => {
            const closed = Promise.withResolvers<void>();
            promptClosed = closed.promise;
            const privatePrompt = secret && message.chatKind !== 'dm';
            const dm =
              privatePrompt &&
              request.mode === 'add' &&
              request.category === 'plugin'
                ? ownerAddress(message.userId)
                : undefined;
            const address: Omit<OutboundMessage, 'text'> = privatePrompt
              ? { chatId: dm?.chatId ?? message.userId, threadId: dm?.threadId }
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
              adapterId,
              chatId: privatePrompt ? conversationId(address) : origin,
              origin,
              secret,
              userId: message.userId,
              respond,
            };
            this.#pending = pending;
            if (secret && this.#running?.cancel === cancel)
              this.#running.secretChatId = pending.chatId;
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
              const current = platform();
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
                replyChoice,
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
                  { adapterId, chatId: pending.chatId },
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
        if (result.category === 'webhook') {
          if (result.summary) await show(result.summary);
          return;
        }
        if (result.category === 'plugin') {
          await show(result.summary ?? m.saved(result.id));
          return;
        }
        const isPlatform = result.category === 'platform';
        const retry = isPlatform
          ? pairing.retryWhenRunning(result.id)
          : undefined;
        if (!result.enabled) {
          await show(finishText(m.disabled(result.id), retry));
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
          return show(
            finishText(
              m.saved(result.id) + '\n' + (details || m.checkStatus),
              retry,
            ),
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
        if (!target || auth.owner(result.id)) {
          await show(finishText(heading));
          return;
        }
        const link = await pairingContact(trace, target);
        const originAdapter = platform();
        const current = runtime.getAdapter(result.id);
        if (!current) {
          await saved();
          return;
        }
        if (auth.owner(result.id)) {
          await show(finishText(heading));
          return;
        }
        const code = auth.createPairingCode(result.id);
        const instructions = pairing.code(
          result.id,
          code,
          current === target ? link : undefined,
        );
        const direct = !delegated && message.chatKind === 'dm';
        const ownerDm =
          delegated && initialOwner ? ownerAddress(initialOwner) : undefined;
        const delivered = await outbound.sendSecret(
          originAdapter,
          direct
            ? choiceReply(
                originAdapter,
                {
                  ...reply(message, ''),
                  ...chatSetupText(finishText(heading, instructions)),
                },
                replyChoice,
              )
            : {
                chatId:
                  ownerDm?.chatId ??
                  (delegated ? initialOwner! : message.userId),
                threadId: ownerDm?.threadId,
                ...chatSetupText(instructions),
              },
        );
        if (!direct || !delivered)
          await show(
            finishText(
              heading,
              delivered ? pairing.sentPrivately : pairing.sendFailed(result.id),
            ),
          );
      } catch (error) {
        if (error instanceof SetupCancelled) return error;
        if (!this.#shutdown.signal.aborted && !cancel.signal.aborted) {
          if (!(error instanceof SetupError)) {
            const attrs = {
              adapterId,
              ...setupTarget,
              step,
              error: errorText(error),
            };
            log({ level: 'error', event: 'setup.failed', ...attrs });
            if (tracedError !== error)
              trace.record('setup.step', attrs, 0, 'error');
          }
          const text = error instanceof SetupError ? error.message : m.failed;
          await show(text).catch(() =>
            log({ level: 'warn', event: 'setup.feedback_failed', adapterId }),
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
