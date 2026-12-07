import type { Auth } from '@tsugimori/auth';
import type { Config } from '@tsugimori/config';
import type {
  ChatRef,
  PlatformAdapter,
  QueuedMedia,
} from '@tsugimori/plugin-sdk';
import type { ApprovalRecord, Store } from '@tsugimori/storage';
import type { Tracer } from '@tsugimori/trace';

import { approvalCallbackId } from '@tsugimori/auth';
import { randomUUID } from 'node:crypto';

import type { Logger } from './hooks.ts';
import type { Outbound, WithheldPush } from './outbound.ts';

import { approvalMessages } from './approval-messages.ts';
import { conversationId } from './outbound.ts';

/** Approval action for one push that an adapter's push setting held back. */
export const pushApprovalAction = 'platform.push';

const previewLength = 300;

interface PushApprovalDependencies {
  auth: Auth;
  describe(error: unknown): string;
  getAdapter(id: string): PlatformAdapter | undefined;
  locale(): Config['locale'];
  log: Logger;
  outbound: Outbound;
  /** The owner's direct message that receives the card. */
  route():
    | {
        adapter: PlatformAdapter;
        address: NonNullable<ReturnType<Store['deliveryAddress']>>;
      }
    | undefined;
  store: Store;
  trace: Tracer;
}

/**
 * Asks the owner before pushing a delivery that an adapter held back with its
 * `ask` push setting. Each approval covers only that one delivery. The held
 * delivery stays in memory, so a restart drops it.
 */
export class PushApprovals {
  readonly #deps: PushApprovalDependencies;
  readonly #pending = new Map<string, WithheldPush>();

  constructor(deps: PushApprovalDependencies) {
    this.#deps = deps;
  }

  async request(withheld: WithheldPush) {
    const { auth, log, outbound, store, trace } = this.#deps;
    const { adapter, error, message } = withheld;
    const target = { adapterId: adapter.id, chatId: conversationId(message) };
    const route = this.#deps.route();
    const owner = route && auth.owner(route.adapter.id);
    if (!route || !owner) {
      log({
        level: 'error',
        event: 'outbound.push_approval_failed',
        ...target,
        taskId: withheld.taskId,
        reason: 'no_owner_dm',
        textLength: error.textLength,
      });
      return;
    }
    const chat = {
      adapterId: route.adapter.id,
      chatId: conversationId(route.address),
    };
    const taskId = randomUUID();
    const now = Date.now();
    store.createTask({
      ...chat,
      id: taskId,
      agentId: null,
      createdAt: now,
      startedAt: null,
      finishedAt: now,
      model: null,
      status: 'completed',
      sourceMessageId: '',
    });
    const approval = auth.createApproval(chat, taskId, owner, {
      action: pushApprovalAction,
      resource: { type: 'chat', ...target },
      reuseGrant: false,
    });
    this.#pending.set(approval.id, withheld);
    const useButtons = route.adapter.capabilities.inlineButtons === true;
    const { buttons } = approvalMessages(this.#deps.locale());
    try {
      await outbound.send(
        route.adapter,
        {
          chatId: route.address.chatId,
          threadId: route.address.threadId,
          text: this.#prompt(target, withheld, useButtons),
          approval: true,
          parseTextMentions: false,
          buttons: useButtons
            ? [
                {
                  id: approvalCallbackId(approval.id, 'approve'),
                  label: buttons.approve,
                },
                {
                  id: approvalCallbackId(approval.id, 'deny'),
                  label: buttons.deny,
                },
              ]
            : undefined,
        },
        {
          // The card is the approval mechanism, so it may push itself.
          approvedPush: true,
          onReceipt: ({ messageId }) =>
            store.linkApproval(approval.id, messageId, {}),
        },
      );
      trace.record('outbound.push_approval_requested', {
        ...target,
        approvalId: approval.id,
        taskId: withheld.taskId ?? null,
      });
    } catch (sendError) {
      this.#pending.delete(approval.id);
      store.cancelApproval(approval.id, Date.now());
      log({
        level: 'error',
        event: 'outbound.push_approval_failed',
        ...target,
        approvalId: approval.id,
        taskId: withheld.taskId,
        textLength: error.textLength,
        error: this.#deps.describe(sendError),
      });
    }
  }

  #prompt(target: ChatRef, { error }: WithheldPush, useButtons: boolean) {
    const m = approvalMessages(this.#deps.locale());
    const text = error.remaining
      .flatMap((part) => ('text' in part ? [part.text] : []))
      .join('\n\n');
    const preview =
      text.length > previewLength ? `${text.slice(0, previewLength)}…` : text;
    const name = this.#deps.store.getChat(target)?.title ?? target.chatId;
    return [
      m.push.title,
      m.push.summary,
      m.push.chat(name),
      m.push.reason(error.reason),
      m.push.size(error.textLength, mediaOf(error.remaining).length),
      ...(preview ? ['', m.push.preview, preview] : []),
      ...(useButtons ? [] : ['', m.reply]),
    ].join('\n');
  }

  /** Delivers or drops the held push once the owner decides. */
  async decide(record: ApprovalRecord, approved: boolean) {
    const { getAdapter, log, outbound, store } = this.#deps;
    const withheld = this.#pending.get(record.id);
    this.#pending.delete(record.id);
    const target =
      record.resource.type === 'chat'
        ? {
            adapterId: record.resource.adapterId,
            chatId: record.resource.chatId,
          }
        : {};
    if (!approved) {
      log({
        level: 'info',
        event: 'outbound.push_denied',
        ...target,
        approvalId: record.id,
        textLength: withheld?.error.textLength,
      });
      return;
    }
    const m = approvalMessages(this.#deps.locale()).push;
    let notice: string | undefined;
    if (!withheld || getAdapter(withheld.adapter.id) !== withheld.adapter) {
      log({
        level: 'warn',
        event: 'outbound.push_approval_unavailable',
        ...target,
        approvalId: record.id,
      });
      notice = m.unavailable;
    } else {
      const { adapter, error, message } = withheld;
      try {
        await outbound.send(adapter, message, {
          approvedPush: true,
          media: mediaOf(error.remaining),
          parts: error.remaining,
        });
        log({
          level: 'info',
          event: 'outbound.push_approved',
          ...target,
          approvalId: record.id,
          textLength: error.textLength,
        });
      } catch (sendError) {
        const detail = this.#deps.describe(sendError);
        log({
          level: 'error',
          event: 'outbound.push_approved_failed',
          ...target,
          approvalId: record.id,
          textLength: error.textLength,
          error: detail,
        });
        notice = m.failed(
          sendError instanceof Error ? sendError.message : String(sendError),
        );
      }
    }
    // The card already shows the decision; only a failure needs a notice.
    const card = getAdapter(record.adapterId);
    const address = store.deliveryAddress(record);
    if (!notice || !card || !address) return;
    await outbound
      .send(
        card,
        {
          chatId: address.chatId,
          threadId: address.threadId,
          replyTo: record.promptMessageId ?? undefined,
          text: notice,
        },
        { approvedPush: true },
      )
      .catch((error: unknown) =>
        log({
          level: 'warn',
          event: 'outbound.push_approval_notice_failed',
          adapterId: record.adapterId,
          approvalId: record.id,
          error: this.#deps.describe(error),
        }),
      );
  }

  /** Drops held pushes whose approvals expired or were withdrawn. */
  discard(id: string) {
    const withheld = this.#pending.get(id);
    if (!withheld) return;
    this.#pending.delete(id);
    this.#deps.log({
      level: 'warn',
      event: 'outbound.push_dropped',
      adapterId: withheld.adapter.id,
      chatId: conversationId(withheld.message),
      approvalId: id,
      reason: 'approval_ended',
      textLength: withheld.error.textLength,
    });
  }
}

function mediaOf(parts: WithheldPush['error']['remaining']): QueuedMedia[] {
  return parts.flatMap((part) => ('media' in part ? [part.media] : []));
}
