import type { Config } from '@tsugimori/config';
import type {
  ChatRef,
  InboundMessage,
  JobRecord,
  OutboundMessage,
  PlatformAdapter,
} from '@tsugimori/plugin-sdk';
import type {
  RunnerRecord,
  Store,
  TicketQuestionCategory,
} from '@tsugimori/storage';
import type { Tracer } from '@tsugimori/trace';

import { isFinalJobStatus, markdownPart } from '@tsugimori/plugin-sdk';

import type { ChatChoices } from './chat-choices.ts';
import type { Logger } from './hooks.ts';
import type { Jobs } from './jobs.ts';
import type { Outbound } from './outbound.ts';
import type { RunnerError, RunnerMessage } from './runner-protocol.ts';
import type { RunnerHub } from './runners.ts';

import { supportsChoices } from './chat-choices.ts';
import { describeError } from './errors.ts';
import { jobQuestion, shortJobId } from './jobs.ts';
import { claudeSecretQuestions } from './runner-protocol.ts';
import { systemMessages } from './system-messages.ts';

type LoginPrompt = Extract<RunnerMessage, { type: 'login.prompt' }>;

/** The owner's message for a failed runner Claude login, in the workspace locale. */
export function runnerLoginFailure(
  m: ReturnType<typeof systemMessages>['runners'],
  id: string,
  error: RunnerError | undefined,
) {
  switch (error?.code) {
    case 'key_invalid':
      return m.loginKeyInvalid(id);
    case 'key_rejected':
      return m.loginKeyRejected(id);
    case 'key_forbidden':
      return m.loginKeyForbidden(id, error.detail ?? error.message);
    case 'key_unverified':
      return m.loginKeyUnverified(id, error.detail ?? '—', error.message);
    case 'login_cancelled':
      return m.loginCancelled(id);
    case 'model_not_found':
      return m.loginModelNotFound(id, error.detail ?? '—');
    default:
      return m.loginFailed(id, error?.detail ?? error?.message ?? '—');
  }
}

interface Target {
  adapter: PlatformAdapter;
  address: Omit<OutboundMessage, 'text'>;
}

interface Dependencies {
  choices: ChatChoices;
  hub: RunnerHub;
  isOwner(adapterId: string, userId: string): boolean;
  jobs: Jobs;
  locale(): Config['locale'];
  log: Logger;
  now?(): number;
  outbound: Outbound;
  primaryOwner(adapterId: string): string | undefined;
  redact(text: string): string;
  /**
   * Sends a private message to the owner's DM and returns the sent message
   * IDs, or undefined when no owner DM took it.
   */
  sendOwnerSecret(
    text: string,
    target: string,
  ): Promise<
    { adapterId: string; chatId: string; messageId: string }[] | undefined
  >;
  store: Store;
  trace: Tracer;
}

interface PendingLogin {
  answer(code: string): Promise<void>;
  expires: number;
  runnerId: string;
}

const key = (adapterId: string, chatId: string, messageId: string) =>
  JSON.stringify([adapterId, chatId, messageId]);

/**
 * Chat ends of runner flows that wait for the owner: relayed Claude logins
 * (the code comes back as a private reply) and escalated job questions (the
 * owner's reply or button goes straight to the job, without a lead turn).
 */
export class RunnerRelay {
  readonly #deps: Dependencies;
  readonly #logins = new Map<string, PendingLogin>();

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  #now() {
    return this.#deps.now?.() ?? Date.now();
  }

  /**
   * Records how a runner's Claude login ended: each API key check the runner
   * reports, and the text the owner is shown, in the trace and the log.
   */
  recordLoginResult(
    runner: RunnerRecord,
    result: Extract<RunnerMessage, { type: 'login.result' }>,
    text: string,
  ) {
    const redact = (value: string) => this.#deps.redact(value);
    const safe = (
      attrs: Readonly<Record<string, boolean | null | number | string>>,
    ) =>
      Object.fromEntries(
        Object.entries(attrs).map(([key, value]) => [
          key,
          typeof value === 'string' ? redact(value) : value,
        ]),
      );
    for (const check of result.checks ?? []) {
      const attrs = safe(check);
      this.#deps.trace.record('runner.key_check', {
        runnerId: runner.id,
        ...attrs,
      });
      this.#deps.log({
        level: 'info',
        event: 'runner.key_check',
        runnerId: runner.id,
        attrs,
      });
    }
    const attrs = {
      outcome: result.ok ? 'ok' : 'failed',
      code: result.error?.code ?? null,
      message: redact(text),
    };
    this.#deps.trace.record(
      'runner.login_result',
      { runnerId: runner.id, ...attrs },
      0,
      result.ok ? 'ok' : 'error',
    );
    this.#deps.log({
      level: result.ok ? 'info' : 'warn',
      event: 'runner.login_result',
      runnerId: runner.id,
      attrs,
    });
  }

  /** DMs the owner the login link; the reply with the code goes to the runner. */
  async loginPrompt(
    runner: RunnerRecord,
    prompt: LoginPrompt,
    answer: (code: string) => Promise<void>,
  ) {
    const m = systemMessages(this.#deps.locale()).runners;
    const text = prompt.url
      ? m.loginPrompt(runner.id, prompt.url, prompt.userCode ?? '')
      : prompt.userCode === claudeSecretQuestions['api-key']
        ? m.loginKeyPrompt(runner.id)
        : prompt.userCode === claudeSecretQuestions.workspace
          ? m.loginWorkspacePrompt(runner.id)
          : prompt.userCode === claudeSecretQuestions.workspaceNotFound
            ? m.loginWorkspaceNotFound(runner.id)
            : m.loginSecretPrompt(runner.id, prompt.userCode ?? 'token');
    const sent = await this.#deps.sendOwnerSecret(text, `runner/${runner.id}`);
    this.#deps.trace.record(
      'runner.login_prompt',
      { runnerId: runner.id, delivered: Boolean(sent?.length) },
      0,
      sent?.length ? 'ok' : 'error',
    );
    if (!sent?.length) {
      this.#deps.log({
        level: 'warn',
        event: 'runner.login_prompt_undelivered',
        runnerId: runner.id,
      });
      return;
    }
    if (!prompt.needsCode) return;
    for (const { adapterId, chatId, messageId } of sent)
      this.#logins.set(key(adapterId, chatId, messageId), {
        answer,
        expires: prompt.expiresAt,
        runnerId: runner.id,
      });
  }

  /**
   * Posts a job's open question to the owner in the job's chat, with the
   * lead's proposal and buttons for the options where the platform has them.
   */
  async escalate(
    job: JobRecord,
    proposal: string,
    target: Target,
    {
      category,
      ticketQuestion,
    }: { category: TicketQuestionCategory; ticketQuestion?: number },
  ) {
    const m = systemMessages(this.#deps.locale()).jobs;
    const question = jobQuestion(this.#deps.store, job.id);
    if (!question) throw new Error(`Job ${job.id} has no question`);
    const text = m.question(
      shortJobId(job.id),
      job.ticketId === null ? '' : `#${job.ticketId}`,
      // The lead's question and proposal are Markdown.
      markdownPart(this.#deps.redact(question.text)),
      markdownPart(this.#deps.redact(proposal)),
    );
    const { adapter, address } = target;
    const message = { ...address, text, parseTextMentions: false };
    // Buttons are sent for the primary owner; any listed owner may answer.
    const owner = this.#deps.primaryOwner(adapter.id);
    const options = question.options ?? [];
    let ids: string[];
    if (options.length && owner && supportsChoices(adapter)) {
      const sent = await this.#deps.choices.send(
        adapter,
        message,
        owner,
        options.map((option) => ({ value: option, label: option })),
        async (choice, finish, event) => {
          await this.answer(job.id, question.questionId, choice.value, {
            adapterId: adapter.id,
            messageId: event.messageId,
            userId: event.userId,
          });
          await finish(m.answered(choice.label));
        },
        { owners: true },
      );
      ids = [sent.address.messageId];
    } else {
      const receipt = await this.#deps.outbound.send(adapter, message);
      ids = receipt.parts?.map(({ messageId }) => messageId) ?? [
        receipt.messageId,
      ];
    }
    this.#deps.jobs.event(job.id, 'escalated', proposal, {
      questionId: question.questionId,
      adapterId: adapter.id,
      chatId: address.chatId,
      ...(address.threadId !== undefined && { threadId: address.threadId }),
      messageIds: ids,
      category,
      ...(ticketQuestion !== undefined && { ticketQuestion }),
    });
    this.#deps.trace.record('job.escalate', {
      jobId: job.id,
      questionId: question.questionId,
    });
    return ids;
  }

  /** The escalated question an inbound reply answers, if any. */
  #escalation(adapterId: string, chatId: string, messageId: string) {
    for (const job of this.#deps.store.activeRunnerJobs()) {
      const escalations = this.#deps.store.jobEvents(job.id, {
        kinds: ['escalated'],
      });
      for (const event of escalations) {
        const data = event.data as {
          adapterId?: string;
          chatId?: string;
          messageIds?: string[];
          questionId?: string;
        } | null;
        if (
          data?.adapterId === adapterId &&
          data.chatId === chatId &&
          data.messageIds?.includes(messageId)
        )
          return { job, questionId: data.questionId ?? '', data };
      }
    }
  }

  /**
   * Sends the owner's answer to the job: a reply or button in the chat, or
   * an answer from the admin console (`by` without a message). When the
   * question was already answered, it goes as a note the job sees with its
   * next message. Returns false when the job has ended.
   */
  async answer(
    jobId: string,
    questionId: string,
    text: string,
    by: { adapterId: string; messageId: string; userId: string } | 'web',
  ) {
    const job = this.#deps.store.getJob(jobId);
    if (!job || isFinalJobStatus(job.status)) return false;
    const open =
      job.status === 'waiting_input'
        ? jobQuestion(this.#deps.store, job.id)
        : undefined;
    const current = open?.questionId === questionId;
    const answer = current
      ? text
      : systemMessages(this.#deps.locale()).jobs.ownerAdds(text);
    await this.#deps.hub.reply(job, {
      by: 'owner',
      questionId: current ? questionId : '',
      text: answer,
    });
    this.#deps.jobs.event(job.id, 'reply', answer, {
      questionId,
      ...(by === 'web'
        ? { by: 'owner', source: 'web' }
        : {
            by: by.userId,
            messageRef: { adapterId: by.adapterId, messageId: by.messageId },
          }),
      ...(!current && { note: true }),
    });
    this.#deps.trace.record('job.reply', {
      jobId: job.id,
      by: 'owner',
      note: !current,
    });
    // The ticket's copy of the question now waits for the decision record.
    const escalated = this.#deps.store
      .jobEvents(job.id, { kinds: ['escalated'] })
      .find(
        ({ data }) =>
          data?.questionId === questionId &&
          typeof data.ticketQuestion === 'number',
      );
    if (escalated && job.ticketId !== null)
      this.#deps.store.updateTicketQuestion(
        job.ticketId,
        escalated.data!.ticketQuestion as number,
        { status: 'answered', answer: text, answerRef: null, closedAt: null },
      );
    return true;
  }

  /**
   * Handles an inbound message that replies to a login prompt or an escalated
   * question. Returns true when it was consumed.
   */
  async receive(
    adapter: PlatformAdapter,
    chat: ChatRef,
    message: InboundMessage,
  ) {
    const replyTo = message.replyTo?.id;
    if (!replyTo || message.edited) return false;
    const owner = this.#deps.isOwner(adapter.id, message.userId);
    const loginKey = key(adapter.id, message.chatId, replyTo);
    const login = this.#logins.get(loginKey);
    if (login) {
      if (!owner) return false;
      // The code is a secret: out of history and deleted where possible.
      this.#deps.store.markSetupSecret(chat, message.messageId);
      await adapter.deleteMessage?.(message).catch((error: unknown) =>
        this.#deps.log({
          level: 'warn',
          event: 'setup.secret_delete_failed',
          adapterId: adapter.id,
          error: describeError(error, this.#deps.redact),
        }),
      );
      this.#logins.delete(loginKey);
      if (login.expires <= this.#now()) return true;
      try {
        await login.answer(message.text.trim());
      } catch (error) {
        const detail = describeError(error, this.#deps.redact);
        this.#deps.log({
          level: 'error',
          event: 'runner.login_answer_failed',
          runnerId: login.runnerId,
          error: detail,
        });
        await this.#deps.sendOwnerSecret(
          systemMessages(this.#deps.locale()).runners.loginFailed(
            login.runnerId,
            error instanceof Error ? error.message : String(error),
          ),
          `runner/${login.runnerId}`,
        );
      }
      return true;
    }
    const escalation = owner
      ? this.#escalation(adapter.id, message.chatId, replyTo)
      : undefined;
    if (!escalation) return false;
    const m = systemMessages(this.#deps.locale()).jobs;
    try {
      await this.answer(
        escalation.job.id,
        escalation.questionId,
        message.text.trim(),
        {
          adapterId: adapter.id,
          messageId: message.messageId,
          userId: message.userId,
        },
      );
    } catch (error) {
      const detail = describeError(error, this.#deps.redact);
      this.#deps.log({
        level: 'warn',
        event: 'job.owner_reply_failed',
        jobId: escalation.job.id,
        error: detail,
      });
      this.#deps.jobs.event(escalation.job.id, 'error', 'owner reply failed', {
        detail,
      });
      await this.#deps.outbound
        .send(adapter, {
          chatId: message.chatId,
          threadId: message.threadId,
          replyTo: message.messageId,
          text: m.replyFailed(
            error instanceof Error ? error.message : String(error),
          ),
          parseTextMentions: false,
        })
        .catch(() => {});
      return true;
    }
    // Shows "answered" on the question where the platform edits messages.
    const questionId = escalation.data.messageIds?.[0];
    if (questionId && adapter.editMessage)
      await this.#deps.outbound
        .edit(
          adapter,
          {
            chatId: message.chatId,
            messageId: questionId,
            threadId: message.threadId,
          },
          `${message.replyTo?.text ?? ''}\n\n${m.answered(message.text.trim())}`.trim(),
          AbortSignal.timeout(10_000),
        )
        .catch((error: unknown) =>
          this.#deps.log({
            level: 'warn',
            event: 'job.answered_edit_failed',
            jobId: escalation.job.id,
            error: describeError(error, this.#deps.redact),
          }),
        );
    return true;
  }
}
