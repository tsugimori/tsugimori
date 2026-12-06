import type {
  AdminReader,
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
import { addHistoryLink, chatHistory } from './chat-history.ts';
import { AdminEvents } from './events.ts';
import { webMessages } from './messages.ts';
import { taskFilter, taskPage } from './tasks.ts';

interface WebDependencies {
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
}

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
) {
  const identity = publication?.identity(request);
  if (identity) return identity.id === 'owner' ? 'owner' : 'viewer';
  if (allowLocalWithoutAccess && isLocal(request)) return 'owner';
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
    const role = webRole(request, this.#publication, allowLocalWithoutAccess);
    if (!role) {
      if (api) apiError(response, 403, 'forbidden');
      else respond(response, 403, m.forbidden);
      return;
    }
    if (this.#stopping || response.destroyed) {
      response.destroy();
      return;
    }
    if (request.method !== 'GET') {
      response.setHeader('Allow', 'GET');
      if (api) apiError(response, 405, 'method');
      else respond(response, 405, m.method);
      return;
    }
    // Inspect the path before URL normalizes dot segments and backslashes.
    if (
      /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)|%(?:2f|5c)|\\/i.test(path) &&
      !/^\/(?:chat|trace|task)\//.test(path)
    ) {
      respond(response, 404, m.notFound);
      return;
    }
    const url = new URL(raw, 'http://127.0.0.1');
    if (api) return await this.#api(url, request, response);
    if (
      /^\/(?:_nuxt|assets)(?:\/|$)|\.[a-z0-9]+$/i.test(path) &&
      !/^\/(?:chat|trace|task)\//.test(path)
    ) {
      const asset = await this.#assets.get(path.slice(1));
      if (!asset) return respond(response, 404, m.notFound);
      return respond(response, 200, asset.body, asset.type, asset.cache);
    }
    const query = url.searchParams;
    const adapter = query.get('adapter');
    const id = query.get('id');
    const topic = query.get('topic');
    const task = query.get('task');
    let redirect: string | undefined;
    if (path === '/chat' && adapter && id) {
      redirect = [
        '/chat',
        encodeURIComponent(adapter),
        encodeURIComponent(id),
        ...(topic ? [encodeURIComponent(topic)] : []),
      ].join('/');
      const before = positiveInt(query.get('before'));
      if (before !== undefined) redirect += `?before=${before}`;
    }
    if ((path === '/trace' || path === '/task') && task)
      redirect = '/task/' + encodeURIComponent(task);
    if (path.startsWith('/trace/')) {
      redirect = '/task/' + path.slice('/trace/'.length) + url.search;
    }
    if (path === '/agents') redirect = '/#agents';
    if (path === '/approvals') redirect = '/ops';
    if (path === '/schedules') redirect = '/ops';
    if (path === '/chats') redirect = '/chat' + url.search;
    if (redirect) {
      response.setHeader('Location', redirect);
      return respond(response, 302, '');
    }
    const page = await this.#assets.page(path);
    const index = page?.body;
    if (index && path.startsWith('/chat/')) {
      const cursor = query.get('before');
      const before = positiveInt(cursor);
      const source = index.toString('utf8');
      if (query.get('view') === 'history') {
        const [adapterId, chatId] = path
          .split('/')
          .slice(2, 4)
          .map((part) => {
            try {
              return decodeURIComponent(part);
            } catch {
              return '';
            }
          });
        if (!adapterId || !chatId || (cursor !== null && before === undefined))
          return respond(response, 400, m.invalidChat);
        const { reader } = this.#deps;
        const data = reader.chat({ adapterId, chatId }, before);
        return data
          ? respond(
              response,
              200,
              chatHistory(source, path, data, reader.workspace()),
              html,
            )
          : respond(response, 404, m.chatNotFound);
      }
      return respond(
        response,
        200,
        addHistoryLink(source, path, m.viewHistory, before),
        html,
      );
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

  async #api(url: URL, request: IncomingMessage, response: ServerResponse) {
    const { reader } = this.#deps;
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
      case '/api/tool-call': {
        const seq = positiveInt(query.get('seq'));
        const call = task && seq ? reader.toolCall(task, seq) : undefined;
        if (call) return json(call);
        break;
      }
    }
    return apiError(response, 404, 'notFound');
  }
}
