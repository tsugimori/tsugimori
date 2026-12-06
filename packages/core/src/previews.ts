import type { Auth } from '@tsugimori/auth';
import type { Publications } from '@tsugimori/ingress';
import type {
  ChatRef,
  LocalEndpoint,
  PreviewCloseReason,
  Publication,
  ToolDefinition,
} from '@tsugimori/plugin-sdk';
import type { Store, StoredPreview } from '@tsugimori/storage';
import type { Tracer } from '@tsugimori/trace';

import { ToolFailure } from '@tsugimori/plugin-sdk';
import { randomUUID } from 'node:crypto';

import type { HookRunner, Logger } from './hooks.ts';

import { describeError } from './errors.ts';

interface PreviewDependencies {
  auth: Auth;
  available(): boolean;
  endpoint(chat: ChatRef, port: number): Promise<LocalEndpoint>;
  hooks: HookRunner;
  ingress: Publications;
  log: Logger;
  maxTtlMinutes(): number;
  /** Removes configured secrets from logged errors. */
  redact(text: string): string;
  store: Store;
  trace: Tracer;
}

interface ActivePreview {
  cleanup(): void;
  closing?: Promise<void>;
  publication: Publication;
  record: StoredPreview;
}

const id = { type: 'string', minLength: 1, maxLength: 128 };

export class Previews {
  readonly #deps: PreviewDependencies;
  readonly #live = new Map<string, ActivePreview>();
  readonly #opening = new Map<string, number>();
  readonly #shutdown = new AbortController();

  constructor(deps: PreviewDependencies) {
    this.#deps = deps;
  }

  start() {
    const { store, trace } = this.#deps;
    for (const preview of store.closePreviewsOnRestart(Date.now()))
      trace.begin('preview.closed', this.#attributes(preview, 'restart'))();
  }

  async stop() {
    this.#shutdown.abort();
    await Promise.allSettled(
      [...this.#live.values()].map((entry) => this.#close(entry, 'shutdown')),
    );
  }

  async detach(adapters: ReadonlySet<string>) {
    await Promise.allSettled(
      [...this.#live.values()]
        .filter(({ record }) => adapters.has(record.adapterId))
        .map((entry) => this.#close(entry, 'service-stopped')),
    );
  }

  list(adapterId: string, chatId?: string) {
    return this.#deps.store
      .listPreviews(adapterId)
      .filter(
        (preview) =>
          chatId === undefined ||
          this.#deps.store.resolveChat(preview).chatId === chatId,
      );
  }

  async ownerClose(adapterId: string, previewId: string, chatId?: string) {
    const entry = this.#live.get(previewId);
    if (
      !entry ||
      entry.record.adapterId !== adapterId ||
      (chatId !== undefined &&
        this.#deps.store.resolveChat(entry.record).chatId !== chatId)
    )
      return false;
    await this.#close(entry, 'requested');
    return true;
  }

  #attributes(record: StoredPreview, reason?: PreviewCloseReason) {
    const {
      adapterId,
      chatId,
      openedBy,
      port,
      url,
      provider,
      id: previewId,
    } = record;
    return {
      adapterId,
      chatId,
      openedBy,
      port,
      url,
      provider,
      previewId,
      ...(reason ? { reason } : {}),
    };
  }

  #close(entry: ActivePreview, reason: PreviewCloseReason) {
    entry.closing ??= this.#finish(entry, reason);
    return entry.closing;
  }

  async #finish(entry: ActivePreview, reason: PreviewCloseReason) {
    const { hooks, log, store, trace } = this.#deps;
    const id = entry.record.id;
    entry.cleanup();
    try {
      await trace.span(
        'preview.closed',
        this.#attributes(entry.record, reason),
        () => entry.publication.close(),
      );
    } catch (error) {
      log({
        level: 'error',
        event: 'preview.close_failed',
        error: describeError(error, this.#deps.redact),
      });
    } finally {
      store.closePreview(id, Date.now(), reason);
      this.#live.delete(id);
      await hooks.emit('preview.closed', { previewId: id });
    }
  }

  tools(): ToolDefinition[] {
    return [
      {
        name: 'preview.open',
        description:
          'Publish a service started with exec.run backgroundPort for this chat. ttl is in minutes, capped by the workspace preview limit.',
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            port: { type: 'integer', minimum: 1, maximum: 65_535 },
            ttl: { type: 'integer', minimum: 1, maximum: 1440 },
          },
          required: ['port', 'ttl'],
        },
        run: async (args, task) => {
          const { port, ttl } = args as { port: number; ttl: number };
          const { chat, principal, taskId } = task;
          const { auth, hooks, log, ingress, store, trace } = this.#deps;
          const signal = AbortSignal.any([task.signal, this.#shutdown.signal]);
          signal.throwIfAborted();
          if (!this.#deps.available() || !ingress.providerId)
            throw new ToolFailure('Previews are unavailable. Check /ingress.');
          const endpoint = await this.#deps.endpoint(chat, port);
          const provider = ingress.providerId;
          const audience =
            auth.isOwner(principal) && ingress.namedPreviews
              ? 'restricted'
              : 'link';
          const chatKey = JSON.stringify(chat);
          const opening = this.#opening.get(chatKey) ?? 0;
          if (opening + this.list(chat.adapterId, chat.chatId).length >= 8)
            throw new ToolFailure('This chat already has eight open previews');
          this.#opening.set(chatKey, opening + 1);
          const lifetime = new AbortController();
          const cancelStart = () => lifetime.abort();
          signal.addEventListener('abort', cancelStart, { once: true });
          endpoint.closed?.addEventListener('abort', cancelStart, {
            once: true,
          });
          const id = randomUUID();
          const name = 'preview.' + id;
          const expiresAt = new Date(
            Date.now() + Math.min(ttl, this.#deps.maxTtlMinutes()) * 60_000,
          );
          let publication: Publication | undefined;
          let active: ActivePreview | undefined;
          try {
            signal.throwIfAborted();
            endpoint.closed?.throwIfAborted();
            publication = await trace.span(
              'preview.open',
              { ...chat, taskId, port, provider },
              () =>
                ingress.publish({
                  name,
                  port: endpoint.port,
                  host: endpoint.host,
                  audience,
                  signal: lifetime.signal,
                  until: expiresAt,
                }),
            );
            signal.throwIfAborted();
            endpoint.closed?.throwIfAborted();
            if (!publication) {
              const reason = ingress
                .status()
                .find((item) => item.name === name)?.reason;
              throw new ToolFailure(
                reason ?? 'The preview is unavailable. Check /ingress.',
              );
            }
            publication.closed.throwIfAborted();
            const url = publication.url;
            const record: StoredPreview = {
              ...chat,
              id,
              port,
              url: new URL(url).origin,
              provider,
              openedBy: principal.userId,
              createdAt: Date.now(),
              expiresAt: expiresAt.getTime(),
              closedAt: null,
              closedReason: null,
            };
            store.openPreview(record);
            const onClose = (reason: PreviewCloseReason) => {
              if (active)
                void this.#close(active, reason).catch((error: unknown) =>
                  log({
                    level: 'error',
                    event: 'preview.close_failed',
                    error: describeError(error, this.#deps.redact),
                  }),
                );
            };
            const serviceStopped = () => onClose('service-stopped');
            const providerStopped = () =>
              onClose(
                Date.now() >= expiresAt.getTime()
                  ? 'expired'
                  : 'provider-stopped',
              );
            const timer = setTimeout(
              () => onClose('expired'),
              Math.max(0, record.expiresAt - Date.now()),
            ).unref();
            endpoint.closed?.addEventListener('abort', serviceStopped, {
              once: true,
            });
            publication.closed.addEventListener('abort', providerStopped, {
              once: true,
            });
            const closed = publication.closed;
            active = {
              publication,
              record,
              cleanup: () => {
                clearTimeout(timer);
                endpoint.closed?.removeEventListener('abort', serviceStopped);
                closed.removeEventListener('abort', providerStopped);
              },
            };
            this.#live.set(id, active);
            signal.removeEventListener('abort', cancelStart);
            endpoint.closed?.removeEventListener('abort', cancelStart);
            trace.begin('preview.opened', this.#attributes(record))();
            await hooks.emit('preview.opened', { previewId: id });
            return { expiresAt, id, provider, url };
          } catch (error) {
            if (active) await this.#close(active, 'service-stopped');
            else {
              lifetime.abort();
              await publication?.close();
            }
            throw error;
          } finally {
            signal.removeEventListener('abort', cancelStart);
            endpoint.closed?.removeEventListener('abort', cancelStart);
            const remaining = (this.#opening.get(chatKey) ?? 1) - 1;
            if (remaining) this.#opening.set(chatKey, remaining);
            else this.#opening.delete(chatKey);
          }
        },
      },
      {
        name: 'preview.close',
        description:
          'Close a preview in this chat that you opened. The adapter owner can close any preview in this chat.',
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { id },
          required: ['id'],
        },
        run: async (args, { chat, principal, signal }) => {
          signal.throwIfAborted();
          const entry = this.#live.get((args as { id: string }).id);
          if (
            !entry ||
            entry.record.adapterId !== chat.adapterId ||
            entry.record.chatId !== chat.chatId ||
            !(
              entry.record.openedBy === principal.userId ||
              this.#deps.auth.isOwner(principal)
            )
          )
            throw new ToolFailure('Preview is unavailable in this chat');
          await this.#close(entry, 'requested');
          return { closed: entry.record.id };
        },
      },
    ];
  }
}
