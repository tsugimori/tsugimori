import type {
  FetchMessageObject,
  FetchQueryObject,
  ListResponse,
  MessageAddressObject,
  MessageStructureObject,
  SearchObject,
} from 'imapflow';

import { renderContextLine, ToolFailure } from '@tsugimori/plugin-sdk';
import { ImapFlow } from 'imapflow';

import type { MailLink } from './text.ts';

import { decodePart, mailBody, redactSnippet, truncate } from './text.ts';

export interface MailSettings {
  host: string;
  password: string;
  port: number;
  username: string;
}

/**
 * The IMAP operations this plugin uses. The plugin never calls a command that
 * changes the mailbox: no STORE, COPY, MOVE, EXPUNGE, APPEND, or SELECT.
 */
export interface ImapSession {
  close(): void;
  connect(): Promise<void>;
  fetchAll(
    range: number[],
    query: FetchQueryObject,
    options: { uid: true },
  ): Promise<FetchMessageObject[]>;
  list(): Promise<ListResponse[]>;
  logout(): Promise<void>;
  mailboxOpen(path: string, options: { readOnly: true }): Promise<unknown>;
  on(event: 'close' | 'error', listener: (error?: unknown) => void): unknown;
  search(
    query: SearchObject,
    options: { uid: true },
  ): Promise<false | number[] | undefined>;
  readonly usable: boolean;
}

export type CreateSession = (settings: MailSettings) => ImapSession;

export const connectTimeoutMs = 15_000;

export const createImapSession: CreateSession = ({
  host,
  password,
  port,
  username,
}) =>
  new ImapFlow({
    host,
    port,
    secure: true,
    auth: { user: username, pass: password },
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: connectTimeoutMs,
    greetingTimeout: 10_000,
    socketTimeout: 60_000,
  }) as unknown as ImapSession;

const networkCodes = new Set([
  'ConnectionTimeout',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'GreetingTimeout',
  'NoConnection',
  'SocketTimeout',
]);

export type MailErrorKind = 'auth' | 'network' | 'other';

export function mailErrorKind(error: unknown): MailErrorKind {
  if (!error || typeof error !== 'object') return 'other';
  if ('authenticationFailed' in error && error.authenticationFailed)
    return 'auth';
  const code = 'code' in error ? String(error.code) : '';
  if (networkCodes.has(code) || /^ERR_TLS|^CERT_|_CERT/u.test(code))
    return 'network';
  return 'other';
}

/** A short, password-free description of an IMAP error. */
export function describeMailError(error: unknown, password: string) {
  const parts: string[] = [];
  if (error && typeof error === 'object') {
    for (const key of ['responseText', 'message', 'code'] as const)
      if (key in error) {
        const value = String((error as Record<string, unknown>)[key] ?? '');
        if (value && !parts.includes(value)) parts.push(value);
      }
  } else if (error !== undefined) parts.push(String(error));
  let text = parts.join(' · ').slice(0, 300) || 'unknown error';
  if (password) text = text.replaceAll(password, '[redacted]');
  return text;
}

const detailLimit = 8_000;

/**
 * The full, password-free description of an error for logs: name, message,
 * server response, code, stack, and the cause chain.
 */
export function describeMailErrorDetail(error: unknown, password: string) {
  const lines: string[] = [];
  const seen = new Set<unknown>();
  let current = error;
  for (let depth = 0; depth < 5 && current !== undefined; depth++) {
    if (seen.has(current)) break;
    seen.add(current);
    const prefix = depth ? 'Caused by: ' : '';
    if (!(current instanceof Error)) {
      lines.push(prefix + String(current));
      break;
    }
    const extra = current as Error & {
      code?: unknown;
      responseStatus?: unknown;
      responseText?: unknown;
    };
    const facts = [
      extra.code !== undefined && `code ${String(extra.code)}`,
      extra.responseStatus !== undefined &&
        `status ${String(extra.responseStatus)}`,
      extra.responseText !== undefined &&
        `response ${String(extra.responseText)}`,
    ].filter(Boolean);
    const stack = current.stack?.split('\n').slice(1).join('\n');
    lines.push(
      `${prefix}${current.name}: ${current.message}` +
        (facts.length ? ` [${facts.join('; ')}]` : '') +
        (stack ? `\n${stack}` : ''),
    );
    current = current.cause;
  }
  let text = lines.join('\n');
  if (password) text = text.replaceAll(password, '[redacted]');
  return text.slice(0, detailLimit);
}

export type MailLog = (step: string, reason: string) => void;

const idleCloseMs = 60_000;

function serialized() {
  let queue = Promise.resolve();
  return <T>(run: () => Promise<T>) => {
    const result = queue.then(run);
    queue = result.then(
      () => {},
      () => {},
    );
    return result;
  };
}

interface Session {
  client: ImapSession;
  mailboxes?: Promise<ListResponse[]>;
  ready: Promise<void>;
}

/** One cached, serialized IMAP connection that closes itself when idle. */
export class Mailbox {
  readonly settings: MailSettings;
  readonly #create: CreateSession;
  readonly #serialize = serialized();
  #idle?: NodeJS.Timeout;
  #session?: Session;
  /** Receives full, redacted error details; the gateway writes them to its log. */
  log: MailLog;

  constructor(
    settings: MailSettings,
    create: CreateSession,
    log: MailLog = () => {},
  ) {
    this.settings = settings;
    this.#create = create;
    this.log = log;
  }

  logError(step: string, error: unknown) {
    this.log(step, describeMailErrorDetail(error, this.settings.password));
  }

  #open() {
    if (this.#session?.client.usable) return this.#session;
    this.#drop();
    const client = this.#create(this.settings);
    const session: Session = { client, ready: client.connect() };
    // imapflow reports socket failures as events; the next call reconnects.
    client.on('error', (error) => {
      this.logError('mail.connection', error);
      this.#drop(session);
    });
    client.on('close', () => this.#drop(session));
    this.#session = session;
    return session;
  }

  #drop(session = this.#session) {
    if (!session || this.#session !== session) return;
    this.#session = undefined;
    clearTimeout(this.#idle);
    try {
      session.client.close();
    } catch (error) {
      this.logError('mail.close', error);
    }
  }

  close() {
    this.#drop();
  }

  /** Run operations on one connection; abort closes the connection. */
  use<T>(
    signal: AbortSignal,
    run: (
      client: ImapSession,
      folder: (name: string) => Promise<string>,
    ) => Promise<T>,
  ) {
    return this.#serialize(async () => {
      signal.throwIfAborted();
      clearTimeout(this.#idle);
      const session = this.#open();
      let onAbort: (() => void) | undefined;
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => {
          this.#drop(session);
          reject(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      });
      const folder = async (name: string) => {
        if (!name.startsWith('\\')) return name;
        session.mailboxes ??= session.client.list();
        const found = (await session.mailboxes).find(
          ({ specialUse }) => specialUse?.toLowerCase() === name.toLowerCase(),
        );
        if (!found) throw new MailboxNotFound(name);
        return found.path;
      };
      try {
        return await Promise.race([
          session.ready.then(() => run(session.client, folder)),
          aborted,
        ]);
      } catch (error) {
        if (!(error instanceof MailboxNotFound || error instanceof ToolFailure))
          this.#drop(session);
        throw error;
      } finally {
        signal.removeEventListener('abort', onAbort!);
        aborted.catch(() => {});
        if (this.#session === session) {
          this.#idle = setTimeout(() => {
            if (this.#session !== session) return;
            this.#session = undefined;
            session.client.logout().catch((error: unknown) => {
              this.logError('mail.logout', error);
              session.client.close();
            });
          }, idleCloseMs);
          this.#idle.unref();
        }
      }
    });
  }
}

export class MailboxNotFound extends Error {
  constructor(name: string) {
    super(`Mailbox not found: ${name}`);
  }
}

async function openFolder(
  client: ImapSession,
  resolve: (name: string) => Promise<string>,
  name: string,
) {
  const path = await resolve(name);
  try {
    // EXAMINE: reading never changes flags such as \Seen.
    await client.mailboxOpen(path, { readOnly: true });
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'responseStatus' in error &&
      error.responseStatus === 'NO'
    )
      throw new MailboxNotFound(name);
    throw error;
  }
  return path;
}

function addresses(list: MessageAddressObject[] | undefined) {
  return (list ?? [])
    .map(({ address, name }) =>
      name && address ? `${name} <${address}>` : (address ?? name ?? ''),
    )
    .filter(Boolean);
}

function isoDate(value: Date | string | undefined) {
  if (value === undefined) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

interface TextPart {
  charset?: string;
  encoding?: string;
  part: string;
}

export interface MailAttachment {
  name?: string;
  size?: number;
  type: string;
}

function attachmentName(node: MessageStructureObject) {
  return node.dispositionParameters?.filename ?? node.parameters?.name;
}

/** Pick the first plain and HTML body parts and list attachments without downloading them. */
export function bodyParts(structure: MessageStructureObject | undefined) {
  const result: {
    attachments: MailAttachment[];
    html?: TextPart;
    plain?: TextPart;
  } = { attachments: [] };
  const visit = (node: MessageStructureObject, root: boolean) => {
    const attachedMessage = node.type.toLowerCase() === 'message/rfc822';
    // An attached message is listed as an attachment, not read as the body.
    if (node.childNodes?.length && !attachedMessage) {
      for (const child of node.childNodes) visit(child, false);
      return;
    }
    const type = node.type.toLowerCase();
    const name = attachmentName(node);
    const part = node.part ?? (root ? '1' : undefined);
    if (
      node.disposition?.toLowerCase() !== 'attachment' &&
      !name &&
      part &&
      (type === 'text/plain' || type === 'text/html')
    ) {
      const key = type === 'text/plain' ? 'plain' : 'html';
      result[key] ??= {
        part,
        encoding: node.encoding,
        charset: node.parameters?.charset,
      };
      return;
    }
    if (type.startsWith('multipart/')) return;
    const size =
      node.size === undefined
        ? undefined
        : node.encoding?.toLowerCase() === 'base64'
          ? Math.floor((node.size * 3) / 4)
          : node.size;
    result.attachments.push({
      type,
      ...(name && { name }),
      ...(size !== undefined && { size }),
    });
  };
  if (structure) visit(structure, true);
  return result;
}

function partText(
  message: FetchMessageObject,
  part: TextPart | undefined,
): string | undefined {
  if (!part) return undefined;
  const raw = message.bodyParts?.get(part.part);
  if (!raw) return undefined;
  return message.binaryParts?.has(part.part)
    ? decodePart(raw, undefined, part.charset)
    : decodePart(raw, part.encoding, part.charset);
}

/** Fetch text parts for many messages, one FETCH per distinct part layout. */
async function fetchText(
  client: ImapSession,
  messages: readonly FetchMessageObject[],
  pick: (message: FetchMessageObject) => (TextPart | undefined)[],
  maxLength: (part: TextPart, message: FetchMessageObject) => number,
) {
  const groups = new Map<
    string,
    { messages: FetchMessageObject[]; parts: TextPart[] }
  >();
  for (const message of messages) {
    const parts = pick(message).filter((part) => part !== undefined);
    if (!parts.length) continue;
    const key = JSON.stringify(
      parts.map((part) => [part.part, maxLength(part, message)]),
    );
    const group = groups.get(key) ?? { messages: [], parts };
    group.messages.push(message);
    groups.set(key, group);
  }
  const bodies = new Map<number, FetchMessageObject>();
  for (const { messages: group, parts } of groups.values()) {
    const fetched = await client.fetchAll(
      group.map(({ uid }) => uid),
      {
        uid: true,
        bodyParts: parts.map((part) => ({
          key: part.part,
          maxLength: maxLength(part, group[0]!),
        })),
      },
      { uid: true },
    );
    for (const message of fetched) bodies.set(message.uid, message);
  }
  return bodies;
}

export interface SearchQuery {
  before?: string;
  folder?: string;
  from?: string;
  limit?: number;
  since?: string;
  subject?: string;
  to?: string;
  unread?: boolean;
}

export const defaultSearchLimit = 10;
export const maxSearchLimit = 50;
const snippetLength = 200;
const dayMs = 86_400_000;

function parseTime(value: string | undefined, name: string) {
  if (value === undefined) return undefined;
  const time = Date.parse(value);
  if (Number.isNaN(time))
    throw new ToolFailure(`${name} must be an ISO 8601 date or date-time`);
  return time;
}

export interface MessageSummary {
  date?: string;
  folder: string;
  from: string;
  snippet: string;
  subject: string;
  to: string;
  uid: number;
  unread: boolean;
}

export interface SearchResult {
  error?: string;
  folder: string;
  matched?: number;
  messages?: MessageSummary[];
  more?: boolean;
  /** More than maxScan messages matched on the server; only the newest were checked. */
  scanLimited?: boolean;
}

/** Wrap mail text so the agent treats it as untrusted external data. */
export function untrusted(content: string) {
  return renderContextLine({ source: 'external', trust: 'untrusted', content });
}

const maxSubject = 300;
const maxAttachmentName = 200;

function untrustedAddresses(list: MessageAddressObject[] | undefined) {
  return untrusted(addresses(list).join(', '));
}

function contains(value: string | undefined, query: string) {
  return value?.toLowerCase().includes(query.toLowerCase()) ?? false;
}

function addressMatches(
  list: MessageAddressObject[] | undefined,
  query: string,
) {
  return (list ?? []).some(
    ({ address, name }) => contains(address, query) || contains(name, query),
  );
}

/**
 * Servers decide how SEARCH matches text; Gmail, for example, matches words
 * and treats plus addresses loosely. Re-check each filter on the envelope so
 * results always match the documented case-insensitive substring rule.
 */
function envelopeMatches(message: FetchMessageObject, query: SearchQuery) {
  const envelope = message.envelope;
  return (
    (!query.to || addressMatches(envelope?.to, query.to)) &&
    (!query.from || addressMatches(envelope?.from, query.from)) &&
    (!query.subject || contains(envelope?.subject, query.subject))
  );
}

export const maxScan = 500;

async function searchOne(
  client: ImapSession,
  resolve: (name: string) => Promise<string>,
  query: SearchQuery,
): Promise<SearchResult> {
  const folder = query.folder ?? 'INBOX';
  const since = parseTime(query.since, 'since');
  const before = parseTime(query.before, 'before');
  const limit = Math.min(query.limit ?? defaultSearchLimit, maxSearchLimit);
  let path: string;
  try {
    path = await openFolder(client, resolve, folder);
  } catch (error) {
    if (error instanceof MailboxNotFound)
      return { folder, error: error.message };
    throw error;
  }
  const criteria: SearchObject = {};
  if (query.to) criteria.to = query.to;
  if (query.from) criteria.from = query.from;
  if (query.subject) criteria.subject = query.subject;
  if (query.unread) criteria.seen = false;
  // IMAP dates have day precision in an unknown time zone; widen by a day and filter exactly below.
  if (since !== undefined) criteria.since = new Date(since - dayMs);
  if (before !== undefined) criteria.before = new Date(before + dayMs);
  if (!Object.keys(criteria).length) criteria.all = true;
  let uids = ((await client.search(criteria, { uid: true })) || []).toSorted(
    (a, b) => b - a,
  );
  let scanLimited = false;
  const exact =
    since !== undefined ||
    before !== undefined ||
    Boolean(query.to || query.from || query.subject);
  if (exact) {
    scanLimited = uids.length > maxScan;
    const scanned = new Map(
      (
        await client.fetchAll(
          uids.slice(0, maxScan),
          { uid: true, internalDate: true, envelope: true },
          { uid: true },
        )
      ).map((message) => [message.uid, message]),
    );
    uids = uids.slice(0, maxScan).filter((uid) => {
      const message = scanned.get(uid);
      if (!message || !envelopeMatches(message, query)) return false;
      if (since === undefined && before === undefined) return true;
      const time = new Date(message.internalDate ?? NaN).getTime();
      return (
        !Number.isNaN(time) &&
        (since === undefined || time >= since) &&
        (before === undefined || time < before)
      );
    });
  }
  const selected = uids.slice(0, limit);
  const summary = {
    folder: path,
    matched: uids.length,
    more: scanLimited || uids.length > selected.length,
    ...(scanLimited && { scanLimited }),
  };
  if (!selected.length) return { ...summary, messages: [] };
  const metadata = (
    await client.fetchAll(
      selected,
      {
        uid: true,
        envelope: true,
        internalDate: true,
        flags: true,
        bodyStructure: true,
      },
      { uid: true },
    )
  ).toSorted((a, b) => b.uid - a.uid);
  const structure = new Map(
    metadata.map((message) => [message.uid, bodyParts(message.bodyStructure)]),
  );
  // Fetch the start of both parts: the plain part may be only a stub.
  const bodies = await fetchText(
    client,
    metadata,
    (message) => {
      const parts = structure.get(message.uid);
      return [parts?.plain, parts?.html];
    },
    (part, message) =>
      structure.get(message.uid)?.plain === part ? 2_048 : 16_384,
  );
  return {
    ...summary,
    messages: metadata.map((message) => {
      const parts = structure.get(message.uid);
      const body = bodies.get(message.uid);
      const subject = message.envelope?.subject ?? '';
      const { text } = mailBody(
        subject,
        body && partText(body, parts?.plain),
        body && partText(body, parts?.html),
      );
      return {
        uid: message.uid,
        folder: path,
        date: isoDate(message.internalDate ?? message.envelope?.date),
        from: untrustedAddresses(message.envelope?.from),
        to: untrustedAddresses(message.envelope?.to),
        subject: untrusted(subject.slice(0, maxSubject)),
        unread: !message.flags?.has('\\Seen'),
        snippet: untrusted(
          redactSnippet(text.replace(/\s+/g, ' ')).slice(0, snippetLength),
        ),
      };
    }),
  };
}

export function searchMail(
  mailbox: Mailbox,
  queries: readonly SearchQuery[],
  signal: AbortSignal,
) {
  return mailbox.use(signal, async (client, resolve) => {
    const results: SearchResult[] = [];
    for (const query of queries)
      results.push(await searchOne(client, resolve, query));
    return results;
  });
}

export interface MessageRef {
  folder?: string;
  uid: number;
}

export interface MailMessage {
  attachments: MailAttachment[];
  cc?: string;
  codes: string[];
  date?: string;
  folder: string;
  from: string;
  links: MailLink[];
  replyTo?: string;
  subject: string;
  text: string;
  to: string;
  truncated: boolean;
  uid: number;
  unread: boolean;
}

export interface ReadResult {
  messages: MailMessage[];
  missing: { error?: string; folder: string; uid: number }[];
}

const maxPartBytes = 512 * 1024;
export const maxTextChars = 60_000;
export const minTextChars = 4_000;

export function readMail(
  mailbox: Mailbox,
  refs: readonly MessageRef[],
  signal: AbortSignal,
): Promise<ReadResult> {
  const textLimit = Math.max(
    minTextChars,
    Math.floor(maxTextChars / Math.max(1, refs.length)),
  );
  const folders = new Map<string, number[]>();
  for (const { folder = 'INBOX', uid } of refs) {
    const uids = folders.get(folder) ?? [];
    if (!uids.includes(uid)) uids.push(uid);
    folders.set(folder, uids);
  }
  return mailbox.use(signal, async (client, resolve) => {
    const found = new Map<string, MailMessage>();
    const missing: ReadResult['missing'] = [];
    for (const [folder, uids] of folders) {
      let path: string;
      try {
        path = await openFolder(client, resolve, folder);
      } catch (error) {
        if (!(error instanceof MailboxNotFound)) throw error;
        for (const uid of uids)
          missing.push({ folder, uid, error: error.message });
        continue;
      }
      const metadata = await client.fetchAll(
        uids,
        {
          uid: true,
          envelope: true,
          internalDate: true,
          flags: true,
          bodyStructure: true,
        },
        { uid: true },
      );
      const structure = new Map(
        metadata.map((message) => [
          message.uid,
          bodyParts(message.bodyStructure),
        ]),
      );
      const bodies = await fetchText(
        client,
        metadata,
        (message) => {
          const parts = structure.get(message.uid);
          return [parts?.plain, parts?.html];
        },
        () => maxPartBytes,
      );
      for (const message of metadata) {
        const parts = structure.get(message.uid)!;
        const body = bodies.get(message.uid);
        const subject = message.envelope?.subject ?? '';
        const content = mailBody(
          subject,
          body && partText(body, parts.plain),
          body && partText(body, parts.html),
        );
        const { text, truncated } = truncate(content.text, textLimit);
        const cc = addresses(message.envelope?.cc);
        const replyTo = addresses(message.envelope?.replyTo);
        const from = addresses(message.envelope?.from);
        found.set(`${folder}\n${message.uid}`, {
          uid: message.uid,
          folder: path,
          date: isoDate(message.internalDate ?? message.envelope?.date),
          from: untrusted(from.join(', ')),
          to: untrustedAddresses(message.envelope?.to),
          ...(cc.length && { cc: untrusted(cc.join(', ')) }),
          ...(replyTo.length &&
            replyTo.join() !== from.join() && {
              replyTo: untrusted(replyTo.join(', ')),
            }),
          subject: untrusted(subject.slice(0, maxSubject)),
          unread: !message.flags?.has('\\Seen'),
          codes: content.codes,
          links: content.links.map(({ text: label, url }) =>
            label ? { url, text: untrusted(label) } : { url },
          ),
          attachments: parts.attachments.map(({ name, ...attachment }) =>
            name
              ? {
                  ...attachment,
                  name: untrusted(name.slice(0, maxAttachmentName)),
                }
              : attachment,
          ),
          text: untrusted(text),
          truncated,
        });
      }
      for (const uid of uids)
        if (!found.has(`${folder}\n${uid}`)) missing.push({ folder, uid });
    }
    const messages: MailMessage[] = [];
    const seen = new Set<string>();
    for (const { folder = 'INBOX', uid } of refs) {
      const key = `${folder}\n${uid}`;
      const message = found.get(key);
      if (message && !seen.has(key)) messages.push(message);
      seen.add(key);
    }
    return { messages, missing };
  });
}
