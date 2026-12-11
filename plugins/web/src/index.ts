import type {
  AdminReader,
  ChatGrantRevocation,
  ChatWriter,
  ChatWriteResult,
  DevelopReader,
  DevelopWriter,
  DevelopWriteResult,
  Ingress,
  Publication,
  PublicationRequest,
} from '@tsugimori/plugin-sdk';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { ingressIdentityHeader } from '@tsugimori/plugin-sdk';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

import { Assets } from './assets.ts';
import { readJson } from './body.ts';
import { chatHistory } from './chat-history.ts';
import { AdminEvents } from './events.ts';
import { jobFilter } from './jobs.ts';
import { webMessages } from './messages.ts';
import { taskFilter, taskPage } from './tasks.ts';

interface WebDependencies {
  /** The owner's writes from the chat page. */
  chat?: ChatWriter;
  /** The development pages' data and the owner's writes from them. */
  develop?: DevelopReader & DevelopWriter;
  ingress?: Ingress;
  /** Logs a failed request with its full error; the caller redacts it. */
  logError?(error: unknown): void;
  now?(): number;
  pingMs?: number;
  reader: AdminReader;
  uiDirectory?: string;
}

interface WebOptions {
  allowLocalWithoutAccess?: boolean;
  listen?: string;
  /** Preview only: treat direct loopback requests as a viewer, not the owner. */
  localViewer?: boolean;
}

/** Owner-only JSON endpoints of the development pages. */
const developRoutes = new Set([
  '/api/develop/answer',
  '/api/develop/job-reply',
  '/api/develop/message',
]);

/** Owner-only JSON endpoints of the chat page. */
const chatRoutes = new Set([
  '/api/chat/allowlist',
  '/api/chat/approval',
  '/api/chat/command',
  '/api/chat/grant',
  '/api/chat/retrigger',
  '/api/chat/schedule',
]);

const writeStatus: Record<string, number> = {
  approvalDecided: 409,
  approvalExpired: 409,
  invalid: 400,
  notFound: 404,
  notMember: 400,
  notOpen: 409,
  notRetriggerable: 409,
  notWaiting: 409,
  offline: 503,
  retriggered: 409,
  running: 409,
  scheduleArranging: 409,
  scheduleClosed: 409,
  scheduleConflict: 409,
  scheduleNeedsUpdate: 409,
  scheduleUnchanged: 409,
  unavailable: 503,
};

const html = 'text/html; charset=utf-8';
const jsonType = 'application/json; charset=utf-8';
const csp =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const uiDirectory = fileURLToPath(
  new URL(
    import.meta.url.endsWith('/src/index.ts') ? '../dist/ui/' : './ui/',
    import.meta.url,
  ),
);

function respond(
  response: ServerResponse,
  status: number,
  body: string | Buffer,
  type = 'text/plain; charset=utf-8',
  cache = 'no-store',
) {
  response.writeHead(status, {
    'Cache-Control': cache,
    'Content-Type': type,
  });
  response.end(body);
}

function apiError(response: ServerResponse, status: number, error: string) {
  respond(response, status, JSON.stringify({ error }), jsonType);
}

function isLocal(request: IncomingMessage) {
  const address = request.socket.remoteAddress;
  return (
    (address === '127.0.0.1' || address === '::1') &&
    /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?$/i.test(
      request.headers.host ?? '',
    ) &&
    ![
      ingressIdentityHeader,
      'cf-access-jwt-assertion',
      'cf-ray',
      'forwarded',
      'x-forwarded-for',
    ].some((key) => key in request.headers)
  );
}

export function webRole(
  request: IncomingMessage,
  publication?: Pick<Publication, 'identity'>,
  allowLocalWithoutAccess = false,
  localRole: 'owner' | 'viewer' = 'owner',
) {
  const identity = publication?.identity(request);
  if (identity) return identity.id === 'owner' ? 'owner' : 'viewer';
  if (allowLocalWithoutAccess && isLocal(request)) return localRole;
}

/** Reads a chat page write's body and runs it, or undefined when the body is invalid. */
function chatWrite(
  chat: ChatWriter,
  path: string,
  input: Record<string, unknown>,
): Promise<ChatWriteResult> | undefined {
  const adapterId = text(input.adapter, 200);
  const chatId = text(input.chat, 500);
  const ref = adapterId && chatId ? { adapterId, chatId } : undefined;
  switch (path) {
    case '/api/chat/approval': {
      const id = text(input.id, 200);
      const { decision } = input;
      if (id && (decision === 'approve' || decision === 'deny'))
        return chat.decideApproval({ id, decision });
      return;
    }
    case '/api/chat/schedule': {
      const id = text(input.id, 200);
      const { action } = input;
      if (
        id &&
        (action === 'pause' || action === 'resume' || action === 'cancel')
      )
        return chat.changeSchedule({ id, action });
      return;
    }
    case '/api/chat/grant': {
      const name = text(input.name, 500);
      const { kind, manager, scope, system } = input;
      const personAdapterId =
        input.personAdapterId === undefined
          ? undefined
          : text(input.personAdapterId, 200);
      if (
        !ref ||
        !name ||
        (kind !== 'egress' && kind !== 'operator' && kind !== 'package') ||
        (scope !== 'chat' && scope !== 'global') ||
        (kind === 'package'
          ? manager !== 'apt' && manager !== 'pip'
          : manager !== undefined) ||
        (system !== undefined && typeof system !== 'boolean') ||
        (input.personAdapterId !== undefined && !personAdapterId)
      )
        return;
      const revocation: ChatGrantRevocation = {
        ...ref,
        kind,
        scope,
        name,
        ...(kind === 'package' && { manager: manager as 'apt' | 'pip' }),
        ...(system === true && { system }),
        ...(personAdapterId && { personAdapterId }),
      };
      return chat.revokeGrant(revocation);
    }
    case '/api/chat/allowlist':
      if (ref && typeof input.allowlisted === 'boolean')
        return chat.setAllowlisted({
          ...ref,
          allowlisted: input.allowlisted,
        });
      return;
    case '/api/chat/retrigger': {
      const seq = Number.isSafeInteger(input.seq) ? (input.seq as number) : 0;
      if (ref && seq > 0) return chat.retrigger({ ...ref, seq });
      return;
    }
    case '/api/chat/command': {
      const userId = text(input.userId, 200);
      const command = text(input.text, 4000);
      if (ref && userId && command)
        return chat.commandAs({ ...ref, userId, text: command });
      return;
    }
  }
}

function text(value: unknown, max: number) {
  return typeof value === 'string' && value.trim() && value.length <= max
    ? value
    : undefined;
}

function positiveInt(value: string | null) {
  const number = Number(value);
  return /^\d+$/.test(value ?? '') && Number.isSafeInteger(number) && number > 0
    ? number
    : undefined;
}

export class AdminServer {
  readonly #deps: WebDependencies;
  readonly #options: WebOptions;
  #publication?: Publication;
  #publishRequest?: PublicationRequest;
  #ingressSignal?: AbortController;
  readonly #assets: Assets;
  readonly #events: AdminEvents;
  readonly #server;
  #unsubscribe?: () => void;
  #stopping = false;

  constructor(deps: WebDependencies, options: WebOptions = {}) {
    this.#deps = deps;
    this.#options = options;
    this.#assets = new Assets(deps.uiDirectory ?? uiDirectory);
    this.#events = new AdminEvents(deps.pingMs);
    this.#server = createServer((request, response) => {
      response.setHeader('Content-Security-Policy', csp);
      response.setHeader('Referrer-Policy', 'no-referrer');
      response.setHeader('X-Content-Type-Options', 'nosniff');
      void this.#handle(request, response).catch((error: unknown) => {
        this.#deps.logError?.(error);
        if (response.headersSent) response.destroy();
        else if (request.url?.startsWith('/api'))
          apiError(response, 500, 'internal');
        else respond(response, 500, this.#fallbackMessages().internal);
      });
    });
  }

  async start() {
    const address = this.#options.listen ?? '127.0.0.1:8787';
    const match = /^(127\.0\.0\.1|\[::1\]):([0-9]{1,5})$/.exec(address);
    if (!match || Number(match[2]) > 65535)
      throw new Error('Web listen must use a loopback address and valid port');
    const listening = Promise.withResolvers<void>();
    this.#server.once('error', listening.reject);
    try {
      this.#server.listen(
        Number(match[2]),
        match[1] === '[::1]' ? '::1' : '127.0.0.1',
        listening.resolve,
      );
      await listening.promise;
    } finally {
      this.#server.off('error', listening.reject);
    }
    this.#stopping = false;
    this.#unsubscribe = this.#deps.reader.subscribe((event) =>
      this.#events.publish(event),
    );
    const binding = this.#server.address() as AddressInfo;
    if (this.#deps.ingress) {
      this.#ingressSignal = new AbortController();
      this.#publishRequest = {
        name: 'web',
        audience: 'restricted',
        port: binding.port,
        host: binding.address === '::1' ? '::1' : '127.0.0.1',
        signal: this.#ingressSignal.signal,
      };
      this.#publication = await this.#deps.ingress.publish(
        this.#publishRequest,
      );
    }
    return binding;
  }

  async stop() {
    if (!this.#server.listening) return;
    this.#stopping = true;
    this.#ingressSignal?.abort();
    await this.#publication?.close();
    this.#publication = undefined;
    this.#publishRequest = undefined;
    this.#unsubscribe?.();
    this.#events.close();
    const closed = Promise.withResolvers<void>();
    this.#server.close((error) =>
      error ? closed.reject(error) : closed.resolve(),
    );
    this.#server.closeAllConnections();
    await closed.promise;
  }

  /** Error pages must render even when reading the workspace locale fails. */
  #fallbackMessages() {
    try {
      return this.#messages();
    } catch (error) {
      this.#deps.logError?.(error);
      return webMessages.en;
    }
  }

  #messages() {
    return webMessages[this.#deps.reader.workspace().locale];
  }

  async #handle(request: IncomingMessage, response: ServerResponse) {
    const { allowLocalWithoutAccess } = this.#options;
    const raw = request.url ?? '/';
    const path = raw.split('?', 1)[0]!;
    const api = path === '/api' || path.startsWith('/api/');
    if (this.#publication?.closed.aborted) this.#publication = undefined;
    if (
      !this.#publication &&
      this.#publishRequest &&
      this.#deps.ingress
        ?.status()
        .some(({ name, state }) => name === 'web' && state === 'published')
    )
      this.#publication = await this.#deps.ingress.publish(
        this.#publishRequest,
      );
    const m = this.#messages();
    const role = webRole(
      request,
      this.#publication,
      allowLocalWithoutAccess,
      this.#options.localViewer ? 'viewer' : 'owner',
    );
    if (!role) {
      if (api) apiError(response, 403, 'forbidden');
      else respond(response, 403, m.forbidden);
      return;
    }
    if (this.#stopping || response.destroyed) {
      response.destroy();
      return;
    }
    const write = developRoutes.has(path) || chatRoutes.has(path);
    const method = write ? 'POST' : 'GET';
    if (request.method !== method) {
      response.setHeader('Allow', method);
      if (api) apiError(response, 405, 'method');
      else respond(response, 405, m.method);
      return;
    }
    if (write) return await this.#write(path, role, request, response);
    // Inspect the path before URL normalizes dot segments and backslashes.
    if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)|%(?:2f|5c)|\\/i.test(path)) {
      respond(response, 404, m.notFound);
      return;
    }
    const url = new URL(raw, 'http://127.0.0.1');
    if (api) return await this.#api(url, role, request, response);
    // Only the build manifest decides what is a file: a page path may end in
    // something that looks like an extension, such as a Teams chat ID
    // `19:…@thread.v2`, and must still reach the page.
    const asset = await this.#assets.get(path.slice(1));
    if (asset)
      return respond(response, 200, asset.body, asset.type, asset.cache);
    if (/^\/(?:_nuxt|assets)(?:\/|$)/.test(path))
      return respond(response, 404, m.notFound);
    if (path === '/') {
      response.setHeader('Location', '/overview');
      return respond(response, 302, '');
    }
    const index = (await this.#assets.page(path))?.body;
    if (index && url.searchParams.get('view') === 'history') {
      const [adapterId, chatId] =
        /^\/chats\/([^/]+)\/([^/]+)$/
          .exec(path)
          ?.slice(1)
          .map((part) => {
            try {
              return decodeURIComponent(part);
            } catch {
              return '';
            }
          }) ?? [];
      const cursor = url.searchParams.get('before');
      const before = positiveInt(cursor);
      if (!adapterId || !chatId || (cursor !== null && !before))
        return respond(response, 400, m.invalidChat);
      const data = this.#deps.reader.chat({ adapterId, chatId }, before);
      return data
        ? respond(
            response,
            200,
            chatHistory(
              index.toString('utf8'),
              path,
              data,
              this.#deps.reader.workspace(),
            ),
            html,
          )
        : respond(response, 404, m.chatNotFound);
    }
    return index
      ? respond(response, 200, index, html)
      : respond(
          response,
          503,
          `<!doctype html><html lang="${this.#deps.reader.workspace().locale}"><title>${m.unavailableTitle}</title><p>${m.unavailable}</p></html>`,
          html,
        );
  }

  async #api(
    url: URL,
    role: 'owner' | 'viewer',
    request: IncomingMessage,
    response: ServerResponse,
  ) {
    const { develop, reader } = this.#deps;
    const query = url.searchParams;
    const now = this.#deps.now?.() ?? Date.now();
    const task = query.get('task');
    const json = (data: unknown) =>
      respond(response, 200, JSON.stringify(data), jsonType);
    switch (url.pathname) {
      case '/api/events':
        return this.#events.open(
          response,
          request.headers['last-event-id'] as string | undefined,
        );
      case '/api/workspace':
        return json({
          ...reader.workspace(),
          role,
          schedules: Boolean(reader.schedules),
          pendingApprovals: reader.pendingApprovals(now),
        });
      case '/api/':
      case '/api/chats':
        return json(reader.chats());
      case '/api/overview':
        return json(reader.overview(now, query.get('agent') ?? undefined));
      case '/api/memory/global':
        return json({ entries: await reader.globalMemory() });
      case '/api/agents':
        return json(reader.agents(now));
      case '/api/approvals':
        return json(
          reader.approvals(query.get('recent') === '50' ? 50 : undefined),
        );
      case '/api/schedules':
        if (reader.schedules) return json(reader.schedules());
        break;
      case '/api/chat': {
        const adapterId = query.get('adapter');
        const chatId = query.get('id');
        const cursor = query.get('before');
        const before = positiveInt(cursor);
        if (!adapterId || !chatId || (cursor !== null && !before))
          return apiError(response, 400, 'invalidChat');
        const data = reader.chat({ adapterId, chatId }, before);
        if (data) return json(data);
        break;
      }
      case '/api/chat/details': {
        const adapterId = query.get('adapter');
        const chatId = query.get('id');
        if (!adapterId || !chatId)
          return apiError(response, 400, 'invalidChat');
        const data = await reader.chatDetails({ adapterId, chatId });
        if (data) return json(data);
        break;
      }
      case '/api/tasks': {
        const filter = taskFilter(query);
        if (!filter) return apiError(response, 400, 'invalidTaskFilter');
        return json(taskPage(reader.tasks(filter), filter));
      }
      case '/api/task': {
        const id = query.get('id');
        const data = id ? await reader.task(id) : undefined;
        if (data) return json(data);
        break;
      }
      case '/api/message-raw': {
        const adapterId = query.get('adapter');
        const chatId = query.get('chat');
        const seq = positiveInt(query.get('seq'));
        if (!adapterId || !chatId || !seq)
          return apiError(response, 400, 'invalidChat');
        const data = reader.messageRaw({ adapterId, chatId }, seq);
        if (data !== undefined) return json(data);
        break;
      }
      case '/api/trace': {
        const trace = task ? reader.trace(task) : undefined;
        if (trace) return json(trace);
        break;
      }
      case '/api/runners':
        if (develop) return json(develop.runners());
        break;
      case '/api/runner-jobs':
        if (develop) return json(develop.runnerJobs(now));
        break;
      case '/api/jobs': {
        if (!develop) break;
        const filter = jobFilter(query);
        if (!filter) return apiError(response, 400, 'invalidJobFilter');
        return json(develop.jobs(filter, now));
      }
      case '/api/job': {
        const id = query.get('id');
        const job = develop && id ? develop.job(id, now) : undefined;
        if (job) return json({ job });
        break;
      }
      case '/api/develop':
        if (develop) return json(develop.overview(now));
        break;
      case '/api/develop/activity':
        if (develop) return json(develop.activity(now));
        break;
      case '/api/develop/ticket': {
        const id = positiveInt(query.get('id'));
        if (!develop || id === undefined) break;
        const result = develop.ticket(id, now);
        if ('ticket' in result) return json(result);
        return respond(
          response,
          404,
          JSON.stringify({ error: 'notFound', ...result }),
          jsonType,
        );
      }
      case '/api/tool-call': {
        const seq = positiveInt(query.get('seq'));
        const call = task && seq ? reader.toolCall(task, seq) : undefined;
        if (call) return json(call);
        break;
      }
    }
    return apiError(response, 404, 'notFound');
  }

  /**
   * Runs an owner write from the development or chat pages. Only the owner
   * may write, and only with a JSON body; viewers get 403 before the body is
   * read.
   */
  async #write(
    path: string,
    role: 'owner' | 'viewer',
    request: IncomingMessage,
    response: ServerResponse,
  ) {
    const { chat, develop } = this.#deps;
    if (role !== 'owner') return apiError(response, 403, 'forbidden');
    const chatRoute = chatRoutes.has(path);
    if (chatRoute ? !chat : !develop)
      return apiError(response, 404, 'notFound');
    const body = await readJson(request);
    if (!body.ok) return apiError(response, body.status, body.error);
    const input = body.value as Record<string, unknown>;
    if (chatRoute)
      return this.#writeResult(response, await chatWrite(chat!, path, input));
    const ticketId = Number.isSafeInteger(input.ticketId)
      ? (input.ticketId as number)
      : undefined;
    let result: DevelopWriteResult | undefined;
    if (path === '/api/develop/answer') {
      const n = Number.isSafeInteger(input.n) ? (input.n as number) : undefined;
      const answer = text(input.text, 2000);
      const option = text(input.option, 10);
      if (
        ticketId !== undefined &&
        n !== undefined &&
        (input.action === 'accept' ||
          (input.action === 'change' && answer !== undefined) ||
          (input.action === 'option' && option !== undefined))
      )
        result = await develop!.answerQuestion({
          ticketId,
          n,
          action: input.action,
          ...(input.action === 'change' && { text: answer }),
          ...(input.action === 'option' && { option }),
        });
    } else if (path === '/api/develop/job-reply') {
      const jobId = text(input.jobId, 200);
      const reply = text(input.text, 4000);
      if (jobId && reply)
        result = await develop!.replyJob({ jobId, text: reply });
    } else {
      const message = text(input.text, 4000);
      if (ticketId !== undefined && message)
        result = await develop!.sendMessage({ ticketId, text: message });
    }
    this.#writeResult(response, result);
  }

  #writeResult(
    response: ServerResponse,
    result: ChatWriteResult | DevelopWriteResult | undefined,
  ) {
    if (!result) return apiError(response, 400, 'invalid');
    if (result.ok)
      return respond(response, 200, JSON.stringify(result), jsonType);
    const body: Record<string, unknown> = { ...result };
    delete body.ok;
    respond(
      response,
      writeStatus[result.error] ?? 500,
      JSON.stringify(body),
      jsonType,
    );
  }
}
