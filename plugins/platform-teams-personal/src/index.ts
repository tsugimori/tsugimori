import type {
  AdapterContext,
  ImageUpload,
  MediaUpload,
  PlatformAdapter,
  PlatformFactory,
  QueuedMedia,
} from '@tsugimori/plugin-sdk';

import {
  definePlugin,
  platformHome,
  PlatformStartError,
  retryableSend,
  ToolFailure,
} from '@tsugimori/plugin-sdk';
import { randomUUID } from 'node:crypto';

import type { Socket } from './trouter.ts';
import type { Wait } from './wire.ts';

import { downloadMedia, fileMaxBytes, imageMaxBytes } from './attachments.ts';
import { LoginRequired, microsoftAuth, teamsPersonalSession } from './auth.ts';
import { chatApi } from './chat-api.ts';
import { credentialStore } from './credentials.ts';
import { inboundMessages } from './history.ts';
import { teamsPeople } from './people.ts';
import { teamsPersonalPresence } from './presence.ts';
import { checks, loginCheck, teamsPersonalLogin } from './setup.ts';
import { teamsMentionSyntax } from './text.ts';
import { listen } from './trouter.ts';
import { prepareImage, uploadMedia, validateUpload } from './upload.ts';
import { chatKind, mri, waitFor } from './wire.ts';

export const teamsAgentGuidance =
  'To tag (mention) someone on Teams, write a Markdown link to teams://user?id= followed by the sender id from their message, for example [Ann](teams://user?id=8:live:ann). This link is the only way to tag; plain @Name text and <at> tags do not notify anyone. Tag people only when they need to see the message.';

const recentChatWindowMs = 7 * 24 * 60 * 60_000;
const recentChatLimit = 50;

interface Dependencies {
  fetch?: typeof globalThis.fetch;
  socket?(url: URL): Socket;
  wait?: Wait;
}

export function createTeamsPersonalAdapter(
  deps: Dependencies,
  {
    account,
    home,
    id,
    workspace,
  }: { account?: string; home: string; id: string; workspace: string },
): PlatformAdapter {
  const fetch = deps.fetch ?? globalThis.fetch;
  const store = credentialStore(workspace, home);
  const microsoft = microsoftAuth(fetch);
  const endpoint = randomUUID();
  let login: PlatformAdapter['login'];
  // Shown to the model as its own name and used for its mentions.
  let displayName: string | undefined;

  function start(ctx: AdapterContext) {
    const controller = new AbortController();
    const signal = ctx.signal
      ? AbortSignal.any([ctx.signal, controller.signal])
      : controller.signal;
    const auth = teamsPersonalSession(microsoft, store, account, signal);
    const api = chatApi(fetch, auth);
    const logError = (event: string, error: unknown) =>
      ctx.logError?.(event, error);
    const people = teamsPeople(fetch, auth, logError);
    const startedAt = Date.now();
    const inbound = inboundMessages(
      ctx,
      api,
      account ?? '',
      startedAt,
      () => displayName,
      people,
    );
    const recent = ctx.recentChats?.(
      startedAt - recentChatWindowMs,
      recentChatLimit,
    );
    for (const chat of recent?.slice(0, recentChatLimit) ?? [])
      inbound.observe(chat);
    void store.read().then(
      (saved) => {
        if (saved && saved.account === account)
          displayName ??= saved.displayName;
      },
      () => {},
    );
    const presence = teamsPersonalPresence(fetch, auth, logError, deps.wait);
    const images = new WeakMap<
      QueuedMedia,
      { message: MediaUpload; size: ReturnType<typeof prepareImage> }
    >();
    const ready = Promise.withResolvers<void>();
    let gatewayReady = !ctx.ready;
    async function waitForGateway(signal: AbortSignal) {
      signal.throwIfAborted();
      if (gatewayReady) return;
      const stopped = Promise.withResolvers<void>();
      const stop = () => stopped.resolve();
      signal.addEventListener('abort', stop, { once: true });
      try {
        await Promise.race([ctx.ready, stopped.promise]);
        signal.throwIfAborted();
        gatewayReady = true;
      } finally {
        signal.removeEventListener('abort', stop);
      }
    }
    const listening = listen(
      {
        authorize: async () => {
          const token = await auth.get();
          displayName = token.displayName;
          return token;
        },
        invalidate: (token) => auth.invalidate(token),
        catchUp: async (signal, loss) => {
          await waitForGateway(signal);
          await inbound.catchUp(signal, loss);
        },
        fetch,
        socket: deps.socket ?? ((url) => new WebSocket(url)),
        receive: async (body, signal) => {
          await waitForGateway(signal);
          await inbound.receive(body, signal);
        },
        registered: (connection) => {
          presence.connect(connection);
          login = 'signed-in';
          ready.resolve();
        },
        waitForLogin: async () => {
          login = 'required';
          ctx.logWarning?.(
            'teams_personal.login_required',
            loginCheck(id).fix?.hint,
          );
          await auth.waitForLogin();
        },
        logError,
      },
      endpoint,
      signal,
      deps.wait,
    ).then(
      () => {
        ready.reject(
          signal.reason ?? new Error('Teams Personal receiver stopped'),
        );
      },
      (error: unknown) => {
        if (error instanceof LoginRequired || auth.required) {
          login = 'required';
          const failure = loginCheck(id);
          ready.reject(new PlatformStartError(failure.detail, { failure }));
          if (!signal.aborted)
            ctx.logWarning?.(
              'teams_personal.login_required',
              failure.fix?.hint,
            );
        } else {
          ready.reject(
            new Error('Could not start the Teams Personal receiver', {
              cause: error,
            }),
          );
          if (!signal.aborted)
            ctx.logError?.('teams_personal.receiver_failed', error);
        }
      },
    );
    return {
      api,
      auth,
      controller,
      getUser: ctx.getUser,
      images,
      inbound,
      listening,
      presence,
      logError,
      ready: ready.promise,
      signal,
    };
  }
  let active: ReturnType<typeof start> | undefined;
  let stopping: Promise<void> | undefined;

  function operation(signal?: AbortSignal) {
    if (!active) throw new Error('Teams Personal receiver is stopped');
    const combined = signal
      ? AbortSignal.any([active.signal, signal])
      : active.signal;
    combined.throwIfAborted();
    return { session: active, signal: combined };
  }

  async function typing(chatId: string, signal: AbortSignal) {
    const current = operation(signal);
    const wait = deps.wait ?? waitFor;
    while (!current.signal.aborted) {
      try {
        await current.session.api.typing(chatId, current.signal);
      } catch (error) {
        if (current.signal.aborted) return;
        current.session.logError('teams_personal.typing_failed', error);
      }
      await wait(4000, current.signal);
    }
  }

  return {
    id,
    kind: 'teams-personal',
    agentGuidance: teamsAgentGuidance,
    capabilities: {
      deleteEvents: true,
      files: { maxBytes: fileMaxBytes },
      images: { maxBytes: imageMaxBytes, maxGroup: 10, queued: true },
      outboundPush: 'free',
      presence: { states: ['online', 'offline'], text: false },
      reactions: true,
      richText: true,
    },
    get login() {
      return active?.auth.required ? 'required' : login;
    },
    get botIdentity() {
      return account ? { id: account, displayName } : undefined;
    },
    async start(ctx) {
      await stopping;
      ctx.signal?.throwIfAborted();
      active ??= start(ctx);
      await active.ready;
    },
    async stop() {
      if (active && !stopping) {
        const current = active;
        current.controller.abort();
        stopping = Promise.all([
          current.listening,
          current.presence.stop(),
          current.auth.stop(),
        ])
          .then(() => {
            if (active === current) active = undefined;
          })
          .finally(() => {
            stopping = undefined;
          });
      }
      await stopping;
    },
    async send(message, options) {
      const { session, signal } = operation(options?.signal);
      const { api, auth, getUser, images, inbound } = session;
      const handles = options?.media ?? [];
      const queued = [...new Set(handles)].map((handle) => {
        const item = images.get(handle);
        if (
          !item ||
          item.message.chatId !== message.chatId ||
          item.message.threadId !== message.threadId ||
          item.message.replyTo !== message.replyTo
        )
          throw new ToolFailure(
            'Teams Personal queued image belongs to a different reply',
          );
        return { ...item, handle };
      });
      for (const { handle } of queued) images.delete(handle);
      const receipt = await api
        .send(
          message,
          signal,
          getUser,
          queued.length
            ? {
                kind: 'image',
                async upload() {
                  const uploaded = [];
                  for (const {
                    message: { file },
                    size,
                  } of queued)
                    uploaded.push(
                      await uploadMedia(
                        fetch,
                        auth,
                        message.chatId,
                        file,
                        signal,
                        size,
                      ),
                    );
                  return uploaded;
                },
              }
            : undefined,
        )
        .catch((error: unknown) => {
          if (retryableSend(error))
            for (const { handle, ...item } of queued) images.set(handle, item);
          throw error;
        });
      inbound.observe(message.chatId);
      if (queued.length)
        return {
          ...receipt,
          parts: [
            {
              messageId: receipt.messageId,
              mediaIds: queued.map(({ handle }) => handle.id),
              text: message.text.trim() ? message.text : '[image]',
            },
          ],
        };
      return receipt;
    },
    async sendImage(message: ImageUpload, signal) {
      const { session } = operation(signal);
      if (!chatKind(message.chatId))
        throw new ToolFailure('Invalid Teams conversation ID');
      const size = prepareImage(message.file);
      const handle = { id: randomUUID(), queued: true as const };
      session.images.set(handle, { message, size });
      return handle;
    },
    async sendFile(message, caller) {
      const { session, signal } = operation(caller);
      const { api, auth, inbound } = session;
      const { chatId, file, replyTo, threadId } = message;
      validateUpload(file, false);
      const receipt = await api.send(
        { chatId, replyTo, text: '', threadId },
        signal,
        session.getUser,
        {
          kind: 'file',
          upload: async () => [
            await uploadMedia(fetch, auth, chatId, file, signal),
          ],
        },
      );
      inbound.observe(chatId);
      return receipt;
    },
    async downloadAttachment(attachment, caller, maxBytes) {
      const { session, signal } = operation(caller);
      return downloadMedia(fetch, session.auth, attachment, signal, maxBytes);
    },
    async sendReaction(message, caller) {
      const { session, signal } = operation(caller);
      await session.api.react(
        message.chatId,
        message.messageId,
        message.emoji,
        signal,
      );
    },
    typing(chat, signal) {
      const current = active;
      if (!current || current.signal.aborted || signal.aborted) return;
      void typing(chat.chatId, signal).catch((error: unknown) => {
        if (!signal.aborted && !current.signal.aborted)
          current.logError('teams_personal.typing_failed', error);
      });
    },
    async setPresence({ state, text }, signal) {
      signal?.throwIfAborted();
      if (!active) throw new Error('Teams Personal receiver is stopped');
      if (text !== undefined)
        throw new ToolFailure(
          'Teams Personal presence does not support status text',
        );
      if (state === 'offline') {
        await active.presence.offline(signal ?? AbortSignal.timeout(1000));
      } else if (state === 'online') {
        active.signal.throwIfAborted();
        active.presence.online();
      } else {
        throw new ToolFailure('Unsupported Teams Personal presence state');
      }
    },
    async deleteMessage(message, caller) {
      const { session, signal } = operation(caller);
      await session.api.deleteOwn(message.chatId, message.messageId, signal);
    },
    async editMessage(target, { format, text }, caller) {
      const { session, signal } = operation(caller);
      await session.api.editOwn(
        target.messageId,
        { ...target, format, text, parseTextMentions: false },
        signal,
        session.getUser,
      );
    },
    async updateChoices(update, caller) {
      const { session, signal } = operation(caller);
      await session.api.editOwn(
        update.messageId,
        update,
        signal,
        session.getUser,
      );
    },
  };
}

const teamsPersonal: PlatformFactory = (
  { id, options },
  { fetch, workspace },
) =>
  createTeamsPersonalAdapter(
    { fetch },
    {
      id,
      account: mri(options?.accountMri),
      workspace,
      home: platformHome(workspace, id),
    },
  );

teamsPersonal.label = 'Teams Personal';
teamsPersonal.mentionSyntax = teamsMentionSyntax;

export default definePlugin({
  name: 'platform-teams-personal',
  adapters: { 'teams-personal': teamsPersonal },
  checks,
  credentialNames: () => [],
  setupSteps: [teamsPersonalLogin()],
});
