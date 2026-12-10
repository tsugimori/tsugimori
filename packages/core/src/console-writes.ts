import type { ChatRef, ChatWriteResult } from '@tsugimori/plugin-sdk';
import type { ChatRecord, MessageRecord, Store } from '@tsugimori/storage';

import type { TaskInput } from './supplements.ts';

/** The platform address of a stored conversation ID; see `conversationId`. */
export function platformChatId(chat: ChatRef, threadId: string | undefined) {
  return threadId !== undefined && chat.chatId.endsWith(`_${threadId}`)
    ? chat.chatId.slice(0, -(threadId.length + 1))
    : chat.chatId;
}

/** A stored inbound message as the platform delivered it, for a new turn. */
export function storedInbound(
  chat: Pick<ChatRecord, 'adapterId' | 'chatId' | 'kind'>,
  stored: MessageRecord & { userId: string },
): TaskInput['message'] {
  const meta = stored.metadata ?? {};
  const threadId = stored.threadId ?? undefined;
  const at = meta.at ?? stored.recordedAt ?? undefined;
  return {
    type: 'message',
    chatId: platformChatId(chat, threadId),
    ...(threadId !== undefined && { threadId }),
    chatKind: chat.kind,
    messageId: stored.messageId,
    userId: stored.userId,
    text: stored.text,
    ...(at !== undefined && { at }),
    ...(meta.attachments?.length && { attachments: meta.attachments }),
    ...(meta.replyTo && { replyTo: meta.replyTo }),
    ...(meta.sender && { sender: meta.sender }),
    ...(meta.userDisplay && { userDisplay: meta.userDisplay }),
    ...(meta.userUsername !== undefined && {
      userUsername: meta.userUsername,
    }),
    ...(meta.botMessage && { botMessage: true }),
    ...(meta.forwarded && {
      forwarded: true,
      forwardOrigin: meta.forwardOrigin,
    }),
    ...(meta.mentionsBot && { mentionsBot: true }),
    ...(meta.repliesToBot && { repliesToBot: true }),
    ...(stored.migratedFromChatId && {
      migratedFromChatId: stored.migratedFromChatId,
    }),
  };
}

const activeStatuses = new Set(['queued', 'running', 'sending']);

/**
 * Why a stored message cannot be re-triggered from the console, or undefined
 * when it can: it never triggered (such as in a chat that is not allowlisted,
 * or a message that did not address the bot), or its last turn failed. A
 * running turn and one that succeeded refuse; the time of the last re-trigger
 * comes along so the console can show it.
 */
export function retriggerRefusal(
  store: Pick<Store, 'getTask' | 'lastManualTrigger' | 'triggersForMessages'>,
  seq: number,
): Extract<ChatWriteResult, { ok: false }> | undefined {
  const decision = store.triggersForMessages([seq]).get(seq);
  if (!decision?.triggered) return;
  const task = decision.taskId ? store.getTask(decision.taskId) : undefined;
  if (task?.status === 'failed') return;
  const last = store.lastManualTrigger(seq);
  return {
    ok: false,
    error:
      task && activeStatuses.has(task.status)
        ? 'running'
        : decision.reason === 'manual'
          ? 'retriggered'
          : 'notRetriggerable',
    ...(last && { at: last.at }),
  };
}
