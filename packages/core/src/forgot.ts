import type { Config } from '@tsugimori/config';
import type { ChatRef } from '@tsugimori/plugin-sdk';
import type { ForgetMessage, Store } from '@tsugimori/storage';
import type { Tracer } from '@tsugimori/trace';

import { realpath, rm } from 'node:fs/promises';
import { basename, sep } from 'node:path';

import type { Logger } from './hooks.ts';
import type { ForgottenMessages } from './outbound-record.ts';

import { systemMessages } from './system-messages.ts';
import { evidenceWithout } from './tickets.ts';
import { mirrorId, mirrorPrefix } from './work-adapter.ts';

/**
 * `reply`: the replied-to message. `thread`: it and the reply chain above it.
 * `session`: messages since the last session start. `all`: every message.
 */
export type ForgetScope = 'all' | 'reply' | 'session' | 'thread';

/** Parses `/forgot` arguments. `confirm` skips the confirmation card. */
export function parseForgetArgs(
  args: string,
  reply: boolean,
): { confirmed: boolean; scope: ForgetScope } | undefined {
  const [scope = '', confirm, extra] = args.split(/\s+/u).filter(Boolean);
  if (extra !== undefined) return;
  if (scope === 'session' || scope === 'all')
    return confirm === undefined || confirm === 'confirm'
      ? { scope, confirmed: confirm === 'confirm' }
      : undefined;
  if (!reply || confirm !== undefined) return;
  if (!scope) return { scope: 'reply', confirmed: true };
  if (scope === 'thread') return { scope, confirmed: true };
}

interface Dependencies {
  busy(chat: ChatRef): boolean;
  /** Withdraws approvals that wait on tasks of one source message. */
  cancelApprovals(
    chat: ChatRef,
    messageId: string,
    sourceChatId?: string,
  ): void;
  /** Stops summary work that may still read the deleted messages. */
  cancelSummary(chat: ChatRef): void;
  describe(error: unknown): string;
  /** Takes the deleted bot messages, so their later edits stay unrecorded. */
  forgotten: ForgottenMessages;
  locale(): Config['locale'];
  log: Logger;
  /** Starts recomputing the summary; undefined when summaries are external. */
  rebuildSummary?(chat: ChatRef, throughSeq: number): Promise<void>;
  /** Deletes files a platform instance published on the gateway media host. */
  removeHostedMedia(adapterId: string, urls: string[]): Promise<number>;
  resetSession(chat: ChatRef): boolean;
  store: Store;
  trace: Tracer;
  workdir(chat: ChatRef): Promise<string>;
}

export class ChatForgetting {
  readonly #deps: Dependencies;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  /**
   * Deletes the selected messages and their records, resets the session and
   * starts the summary recomputation. Returns the reply for the requester.
   */
  async run(
    chat: ChatRef,
    scope: ForgetScope,
    selected: readonly ForgetMessage[],
    userId: string,
    throughSeq: number,
  ) {
    const { log, store, trace } = this.#deps;
    const m = systemMessages(this.#deps.locale()).forgot;
    chat = store.resolveChat(chat);
    const attrs = { ...chat, scope, userId };
    const ids = new Set(selected.map(({ messageId }) => messageId));
    // Copies of the messages in ticket work chats.
    const mirrors = new Map<string, { chat: ChatRef; seqs: number[] }>();
    for (const messageId of ids)
      for (const mirror of store.ticketMirrors(
        mirrorId({ ...chat, messageId }),
      )) {
        const key = JSON.stringify([mirror.adapterId, mirror.chatId]);
        const entry = mirrors.get(key) ?? {
          chat: { adapterId: mirror.adapterId, chatId: mirror.chatId },
          seqs: [],
        };
        entry.seqs.push(mirror.seq);
        mirrors.set(key, entry);
      }
    if (
      this.#deps.busy(chat) ||
      [...mirrors.values()].some(({ chat }) => this.#deps.busy(chat))
    ) {
      trace.record('chat.forgot', { ...attrs, outcome: 'busy' });
      return m.busy;
    }
    try {
      // From here on, an edit of a deleted bot message records nothing;
      // records of earlier sends and edits are deleted below.
      for (const { direction, messageId, migratedFromChatId } of selected)
        if (direction === 'outbound')
          this.#deps.forgotten.add(
            chat.adapterId,
            migratedFromChatId || chat.chatId,
            [messageId],
          );
      this.#deps.cancelSummary(chat);
      for (const { chat: work } of mirrors.values())
        this.#deps.cancelSummary(work);
      const files = await this.#downloads(chat, ids);
      const hosted = selected.flatMap(({ direction, seq }) =>
        direction === 'outbound'
          ? (store.messageBySeq(seq)?.metadata?.hostedMedia ?? [])
          : [],
      );
      for (const { direction, messageId, migratedFromChatId } of selected)
        if (direction === 'inbound')
          this.#deps.cancelApprovals(
            chat,
            messageId,
            migratedFromChatId || undefined,
          );
      const mirrorIds = [...ids].map((messageId) =>
        mirrorId({ ...chat, messageId }),
      );
      const evidenceIds = new Set(mirrorIds);
      // Spans of the deleted tasks and messages must reach storage before
      // the deletion, with nothing awaited in between.
      await trace.flush();
      const counts = store.forgetMessages(
        chat,
        selected.map(({ seq }) => seq),
        {
          dropSummary: scope === 'all',
          evidenceIds: [...evidenceIds],
          evidence: (artifact) => evidenceWithout(evidenceIds, artifact),
        },
      );
      const add = (more: Record<string, number>) => {
        for (const [table, count] of Object.entries(more))
          counts[table] = (counts[table] ?? 0) + count;
      };
      // Other messages that quoted a deleted one keep only its ID.
      const quotes = store.forgetQuotes(chat, [...ids]);
      add({
        quoted_messages: quotes.counts.quoted_messages ?? 0,
        chat_summary_versions: quotes.counts.chat_summary_versions ?? 0,
      });
      if (quotes.counts.chat_summaries) counts.chat_summaries = 1;
      const summaryChanged = Boolean(counts.chat_summaries);
      // Work chats hold copies of the deleted messages and of the messages
      // that quoted them. A mirror quotes its reply target by mirror ID and
      // the rest of the reply chain by platform ID.
      const workChats = new Map(
        [...mirrors].map(([key, { chat }]) => [key, chat]),
      );
      for (const messageId of quotes.messageIds)
        for (const mirror of store.ticketMirrors(
          mirrorId({ ...chat, messageId }),
        ))
          workChats.set(JSON.stringify([mirror.adapterId, mirror.chatId]), {
            adapterId: mirror.adapterId,
            chatId: mirror.chatId,
          });
      for (const [key, work] of workChats) {
        const seqs = mirrors.get(key)?.seqs ?? [];
        const deleted = seqs.length
          ? store.forgetMessages(work, seqs, {
              dropSummary: false,
              evidenceIds: [],
              evidence: () => undefined,
            })
          : {};
        const quoted = store.forgetQuotes(
          work,
          [...ids, ...mirrorIds],
          mirrorPrefix(chat),
        ).counts;
        add({
          mirrored_messages: deleted.messages ?? 0,
          quoted_messages: quoted.quoted_messages ?? 0,
        });
        this.#deps.resetSession(work);
        if (deleted.chat_summaries || quoted.chat_summaries)
          void this.#deps.rebuildSummary?.(work, Number.MAX_SAFE_INTEGER);
      }
      this.#deps.resetSession(chat);
      if (scope !== 'all' && summaryChanged)
        void this.#deps.rebuildSummary?.(chat, throughSeq);
      let removed = 0;
      for (const path of files) {
        try {
          await rm(path);
          removed++;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          log({
            level: 'error',
            event: 'chat.forgot_file_failed',
            ...chat,
            target: path,
            error: this.#deps.describe(error),
          });
        }
      }
      if (hosted.length)
        try {
          removed += await this.#deps.removeHostedMedia(chat.adapterId, hosted);
        } catch (error) {
          log({
            level: 'error',
            event: 'chat.forgot_file_failed',
            ...chat,
            target: 'hosted-media',
            error: this.#deps.describe(error),
          });
        }
      // A send or edit of a deleted bot message whose span was still
      // queued for storage when the deletion ran.
      const sent = selected.filter(({ direction }) => direction === 'outbound');
      if (sent.length) {
        await trace.flush();
        add({ trace_spans: store.forgetSentSpans(chat, sent) });
      }
      const total = (table: string) => counts[table] ?? 0;
      const recorded = {
        messages: total('messages'),
        mirrors: total('mirrored_messages'),
        quotes: total('quoted_messages'),
        tasks: total('tasks'),
        toolCalls: total('tool_calls'),
        traceSpans: total('trace_spans'),
        approvals: total('approvals'),
        summary: total('chat_summaries'),
        summaryVersions: total('chat_summary_versions'),
        evidence: total('ticket_evidence') + total('ticket_artifacts'),
        files: removed,
      };
      trace.record('chat.forgot', {
        ...attrs,
        outcome: 'deleted',
        selected: selected.length,
        ...recorded,
      });
      log({
        level: 'info',
        event: 'chat.forgot',
        ...chat,
        scope,
        userId,
        counts: { ...counts, files: removed },
      });
      return m.done(recorded);
    } catch (error) {
      const detail = this.#deps.describe(error);
      log({
        level: 'error',
        event: 'chat.forgot_failed',
        ...chat,
        scope,
        userId,
        error: detail,
      });
      trace.record('chat.forgot', { ...attrs, error: detail }, 0, 'error');
      return m.failed;
    }
  }

  /** Workspace files that `attachment.get` downloaded from these messages. */
  async #downloads(chat: ChatRef, ids: ReadonlySet<string>) {
    const workdir = await realpath(await this.#deps.workdir(chat)).catch(
      () => undefined,
    );
    if (!workdir) return [];
    const paths = new Set<string>();
    for (const { result } of this.#deps.store.chatToolCalls(
      chat,
      'attachment.get',
    )) {
      let items: unknown;
      try {
        items = (JSON.parse(result ?? 'null') as { items?: unknown } | null)
          ?.items;
      } catch {
        continue;
      }
      if (!Array.isArray(items)) continue;
      for (const item of items as { messageId?: unknown; path?: unknown }[]) {
        const { messageId, path } = item ?? {};
        if (
          typeof messageId === 'string' &&
          ids.has(messageId) &&
          typeof path === 'string' &&
          path.startsWith(workdir + sep) &&
          basename(path).startsWith('attachment-')
        )
          paths.add(path);
      }
    }
    return [...paths];
  }
}

/** The first and last record time of the selection, for the confirmation card. */
export function forgetRange(selected: readonly ForgetMessage[]) {
  let range: { from: number; to: number } | undefined;
  for (const { recordedAt: at } of selected)
    if (at !== null)
      range = range
        ? { from: Math.min(range.from, at), to: Math.max(range.to, at) }
        : { from: at, to: at };
  return range;
}
