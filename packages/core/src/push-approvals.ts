import type { Auth } from '@tsugimori/auth';
import type { Config } from '@tsugimori/config';
import type {
  ChatRef,
  OutboundPart,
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

type PushContinuation = Extract<
  NonNullable<ApprovalRecord['continuation']>,
  { kind: 'push' }
>;

interface PushApprovalDependencies {
  auth: Auth;
  describe(error: unknown): string;
  getAdapter(id: string): PlatformAdapter | undefined;
  locale(): Config['locale'];
  log: Logger;
  outbound: Outbound;
  /** The owner's DM that receives the card for a push held on `origin`. */
  route(origin: string):
    | {
        adapter: PlatformAdapter;
        address: { chatId: string; threadId?: string };
        ownerId: string;
      }
    | undefined;
  store: Store;
  trace: Tracer;
}

/**
 * Asks the owner before pushing a delivery that an adapter held back with its
 * `ask` push setting. Each approval covers only that one delivery. The held
 * delivery is stored with the approval, so a pending card survives a restart.
 * Queued media exist only in the adapter's memory: after a restart or an
 * adapter reload the text is pushed and the lost media are recorded.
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
    const route = this.#deps.route(adapter.id);
    if (!route) {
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
    const address: PushContinuation['message'] = Object.fromEntries(
      Object.entries(message).filter(
        ([key]) => key !== 'approval' && key !== 'buttons' && key !== 'text',
      ),
    ) as PushContinuation['message'];
    const approval = auth.createApproval(
      chat,
      taskId,
      route.ownerId,
      {
        action: pushApprovalAction,
        resource: { type: 'chat', ...target },
        reuseGrant: false,
      },
      {
        continuation: {
          kind: 'push',
          message: address,
          parts: error.remaining.map((part) =>
            'text' in part ? { text: part.text } : { mediaId: part.media.id },
          ),
          reason: error.reason,
          taskId: withheld.taskId ?? null,
        },
      },
    );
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
          onReceipt: ({ messageId }) =>
            store.linkApproval(approval.id, messageId, {}),
        },
      );
      trace.record('outbound.push_approval_requested', {
        ...target,
        approvalId: approval.id,
        cardAdapterId: chat.adapterId,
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
        cardAdapterId: chat.adapterId,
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
    const held =
      record.continuation?.kind === 'push' ? record.continuation : undefined;
    const target =
      record.resource.type === 'chat'
        ? {
            adapterId: record.resource.adapterId,
            chatId: record.resource.chatId,
          }
        : undefined;
    const textLength = held && textLengthOf(held);
    if (!approved) {
      log({
        level: 'info',
        event: 'outbound.push_denied',
        ...target,
        approvalId: record.id,
        textLength,
      });
      return;
    }
    const m = approvalMessages(this.#deps.locale()).push;
    const adapter = target && getAdapter(target.adapterId);
    // The held media handles belong to the adapter instance that queued them.
    const live =
      withheld && adapter === withheld.adapter ? withheld : undefined;
    const parts: OutboundPart[] = live
      ? [...live.error.remaining]
      : (held?.parts.flatMap((part) => ('text' in part ? [part] : [])) ?? []);
    const lostMedia = live
      ? []
      : (held?.parts.flatMap((part) =>
          'mediaId' in part ? [part.mediaId] : [],
        ) ?? []);
    let notice: string | undefined;
    if (!adapter || !held || (!live && !parts.length)) {
      log({
        level: 'error',
        event: 'outbound.push_approval_unavailable',
        ...target,
        approvalId: record.id,
        reason: !adapter
          ? 'platform_not_running'
          : !held
            ? 'no_held_message'
            : 'media_lost',
        textLength,
        mediaIds: lostMedia,
      });
      notice = m.unavailable;
    } else {
      if (lostMedia.length)
        log({
          level: 'error',
          event: 'outbound.push_media_lost',
          ...target,
          approvalId: record.id,
          taskId: held.taskId ?? undefined,
          reason: withheld ? 'adapter_reloaded' : 'not_in_memory',
          mediaIds: lostMedia,
          textLength,
        });
      try {
        await outbound.send(
          adapter,
          live
            ? live.message
            : {
                ...held.message,
                text: parts
                  .flatMap((part) => ('text' in part ? [part.text] : []))
                  .join('\n\n'),
              },
          {
            approvedPush: true,
            media: mediaOf(parts),
            parts,
          },
        );
        log({
          level: 'info',
          event: 'outbound.push_approved',
          ...target,
          approvalId: record.id,
          textLength,
          mediaCount: lostMedia.length,
        });
        if (lostMedia.length) notice = m.mediaLost(lostMedia.length);
      } catch (sendError) {
        const detail = this.#deps.describe(sendError);
        log({
          level: 'error',
          event: 'outbound.push_approved_failed',
          ...target,
          approvalId: record.id,
          textLength,
          error: detail,
        });
        notice = m.failed(
          sendError instanceof Error ? sendError.message : String(sendError),
        );
      }
    }
    // The card already shows the decision; only a failure or loss needs a notice.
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

  /** Drops a held push whose approval expired or was withdrawn. */
  discard(record: ApprovalRecord) {
    if (record.action !== pushApprovalAction) return;
    this.#pending.delete(record.id);
    const held =
      record.continuation?.kind === 'push' ? record.continuation : undefined;
    this.#deps.log({
      level: 'warn',
      event: 'outbound.push_dropped',
      ...(record.resource.type === 'chat' && {
        adapterId: record.resource.adapterId,
        chatId: record.resource.chatId,
      }),
      approvalId: record.id,
      reason: 'approval_ended',
      textLength: held && textLengthOf(held),
    });
  }
}

function mediaOf(parts: readonly OutboundPart[]): QueuedMedia[] {
  return parts.flatMap((part) => ('media' in part ? [part.media] : []));
}

function textLengthOf({ parts }: PushContinuation) {
  return parts.reduce(
    (total, part) => total + ('text' in part ? part.text.length : 0),
    0,
  );
}
