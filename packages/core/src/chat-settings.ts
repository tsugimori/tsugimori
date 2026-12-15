import type { ChatRef } from '@tsugimori/plugin-sdk';
import type { ChatRecord, Store } from '@tsugimori/storage';

import { platformChatId } from './console-writes.ts';

/**
 * The chat settings a thread takes from its parent chat while it has no value
 * of its own. Memory, history, the allowlist (see `Auth.isAllowlisted`) and
 * the chat's other state stay the thread's own.
 */
export const parentChatSettings = [
  'agentId',
  'devMode',
  'memoryEnabled',
  'model',
  'parallelLimit',
  'serviceTier',
  'thinking',
  'triggerMode',
] as const satisfies readonly (keyof ChatRecord)[];

/**
 * Resolves a chat's settings in one place. A thread of a platform that
 * declares `threadsFollowParent` uses its parent chat's value for every
 * setting in `parentChatSettings` it has not set itself; setting commands
 * still write to the thread alone. Other chats read their own record.
 */
export class ChatSettings {
  readonly #followsParent: (adapterId: string) => boolean;
  readonly #store: Pick<
    Store,
    'deliveryAddress' | 'getChat' | 'listChats' | 'resolveChat'
  >;

  constructor(deps: {
    followsParent(adapterId: string): boolean;
    store: Pick<
      Store,
      'deliveryAddress' | 'getChat' | 'listChats' | 'resolveChat'
    >;
  }) {
    this.#followsParent = deps.followsParent;
    this.#store = deps.store;
  }

  /** The parent chat of a thread whose platform declares that threads follow it. */
  parent(chat: ChatRef): ChatRef | undefined {
    if (!this.#followsParent(chat.adapterId)) return;
    const threadId = this.#store.deliveryAddress(chat)?.threadId;
    if (threadId === undefined) return;
    const chatId = platformChatId(chat, threadId);
    if (chatId === chat.chatId) return;
    return this.#store.resolveChat({ adapterId: chat.adapterId, chatId });
  }

  /** The threads whose parent chat is `chat`. */
  threads(chat: ChatRef): ChatRef[] {
    if (!this.#followsParent(chat.adapterId)) return [];
    return this.#store
      .listChats()
      .filter(
        (record) =>
          record.adapterId === chat.adapterId &&
          record.chatId.startsWith(`${chat.chatId}_`) &&
          this.parent(record)?.chatId === chat.chatId,
      )
      .map(({ adapterId, chatId }) => ({ adapterId, chatId }));
  }

  /** The chat's record with the settings it takes from its parent chat. */
  get(chat: ChatRef): ChatRecord | undefined {
    const own = this.#store.getChat(chat);
    return own && this.inherit(chat, own);
  }

  /** Fills the settings `own` leaves unset from the chat's parent chat. */
  inherit<T extends Partial<ChatRecord>>(chat: ChatRef, own: T): T {
    const parentRef = this.parent(chat);
    const parent = parentRef && this.#store.getChat(parentRef);
    if (!parent) return own;
    const resolved = { ...own };
    for (const key of parentChatSettings)
      if (own[key] == null) Object.assign(resolved, { [key]: parent[key] });
    return resolved;
  }
}
