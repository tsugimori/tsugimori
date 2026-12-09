// Helpers shared by the gateway test files.
import type { AgentRequest } from '@tsugimori/plugin-sdk';
import type { SqliteStore } from '@tsugimori/storage-sqlite';

import { adapterId, chat } from './gateway.ts';

/** Downloads one attachment; a single failed item fails the call. */
export async function getAttachment(
  tool: AgentRequest['tools'][number],
  messageId: string | undefined,
  index: number,
) {
  const { items } = (await tool.run({ items: [{ messageId, index }] })) as {
    items: { mime: string; path: string; size: number }[];
  };
  return items[0]!;
}

export function seedMemoryMessage(
  store: SqliteStore,
  room: typeof chat,
  messageId: string,
  metadata?: { botMessage: boolean; forwarded: boolean },
) {
  return store.recordInbound(
    { ...room, kind: 'group', title: null },
    { adapterId, userId: 'alice', display: 'Alice' },
    {
      ...room,
      direction: 'inbound',
      messageId,
      userId: 'alice',
      replyTo: null,
      raw: null,
      threadId: null,
      text: messageId,
      metadata,
    },
  )!;
}

export const humanMemoryMetadata = { botMessage: false, forwarded: false };
