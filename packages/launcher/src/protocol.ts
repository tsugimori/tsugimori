import { randomUUID } from 'node:crypto';

export const deploymentAction = 'system.deploy_update';
export const installCommand =
  'curl -fsSL https://raw.githubusercontent.com/tsugimori/tsugimori/main/install.sh | sh';
export const updateCommitLimit = 20;

export interface UpdateProposal {
  commitCount: number;
  commits: { sha: string; subject: string }[];
  compareUrl?: string;
  from: string;
  migrations: boolean;
  to: string;
}

export type UpdateBuildStep =
  'build' | 'check' | 'checkout' | 'clean' | 'fetch' | 'install';

export type UpdateHealthFailure = (
  | { kind: 'revision_mismatch'; sha: string }
  | { kind: 'schema_mismatch' | 'timed_out' }
  | { detail: string; kind: 'gateway_error' | 'unattached' }
) & { logTail?: string };

export type UpdateRollbackReason =
  | { failure: UpdateHealthFailure; kind: 'health_failed' }
  | { detail?: string; kind: 'launcher_failed' };

export type UpdateReport =
  | { kind: 'up_to_date'; sha: string }
  | { kind: 'previously_failed'; sha: string }
  | { kind: 'awaiting_approval'; sha: string }
  | { kind: 'check_in_progress' }
  | { kind: 'updated'; sha: string }
  | { kind: 'rolled_back'; reason: UpdateRollbackReason; sha: string }
  | { failure: UpdateHealthFailure; kind: 'rollback_unhealthy' }
  | { kind: 'revision_changed' }
  | { kind: 'built_revision_changed' }
  | { kind: 'idle_timeout'; minutes: number }
  | { detail: string; kind: 'deploy_failed'; step: 'backup' | 'switch' }
  | { detail: string; kind: 'build_failed'; step: UpdateBuildStep }
  | { detail: string; kind: 'check_failed' };

export interface UpdateStatus {
  agents: { attached: boolean; id: string }[];
  platforms: { attached: boolean; id: string }[];
  schemaMatches: boolean;
  sha: string;
}

export type ApprovalState =
  | { status: 'pending' | 'ended' }
  | { automatic: boolean; decidedAt: number; status: 'approved' };

export type UpdateApproval =
  | { status: 'skipped' }
  | { expiresAt: number; id: string; status: 'pending' }
  | { automatic: boolean; id: string; status: 'approved' };

export type DrainResult = { database: string } | { busy: true };

export interface LauncherHello {
  bootloaderOutdated: boolean;
  sha: string;
  /** The repository URL and branch the launcher takes updates from. */
  source?: UpdateSource;
}

export interface UpdateSource {
  branch: string;
  url: string;
}

export type GatewayRequests = {
  approval: [{ id: string }, ApprovalState];
  drain: [{ id: string; sha: string }, DrainResult];
  propose: [UpdateProposal & { boot?: boolean }, UpdateApproval];
  report: [
    { approvalId?: string; report: UpdateReport; requesterTask?: string },
    void,
  ];
  resume: [undefined, void];
  status: [undefined, UpdateStatus];
  /** Chats whose turns asked for this update; the gateway wakes each with its result. */
  watch: [{ approvalId: string; requesterTasks: string[] }, void];
};

/** The latest revision is the last one fetched when a check is already running or fails. */
export type CheckResult =
  | { latest: string; status: 'checked' }
  | { latest?: string; status: 'busy' }
  | { detail: string; latest?: string; status: 'failed' };

type LauncherRequests = {
  bootCheck: [{ checkMinutes: number }, { update?: UpdateProposal }];
  check: [{ requesterTask?: string }, CheckResult];
  scheduleChecks: [{ checkMinutes: number }, void];
};

type Routes = Record<string, [unknown, unknown]>;
type Handlers<R extends Routes> = {
  [K in keyof R]: (body: R[K][0]) => R[K][1] | Promise<R[K][1]>;
};

type Response =
  | { body?: unknown; id: string; ok: true }
  | {
      error: string;
      id: string;
      ok: false;
    };
type Notification =
  | ({ type: 'hello' } & LauncherHello)
  | {
      text: string;
      type: 'stderr';
    };
type Message =
  | Response
  | Notification
  | {
      body: unknown;
      id: string;
      type: string;
    };

interface Channel {
  connected?: boolean;
  off(
    event: 'message' | 'disconnect',
    listener: (message: unknown) => void,
  ): this;
  on(
    event: 'message' | 'disconnect',
    listener: (message: unknown) => void,
  ): this;
  send?(message: Message, callback: (error: Error | null) => void): boolean;
}

class Peer<Incoming extends Routes, Outgoing extends Routes> {
  readonly #pending = new Map<string, (response?: Response) => void>();
  #closed = false;
  readonly #channel: Channel;
  readonly #notification?: (message: Notification) => void;
  handlers?: Handlers<Incoming>;

  constructor(
    channel: Channel,
    notification?: (message: Notification) => void,
  ) {
    this.#channel = channel;
    this.#notification = notification;
    channel.on('message', this.#message);
    channel.on('disconnect', this.close);
  }

  get connected() {
    return !this.#closed && this.#channel.connected === true;
  }

  #send(message: Message, failed: (error: Error) => void = () => {}) {
    try {
      if (!this.connected || !this.#channel.send)
        throw new Error('Update IPC channel is disconnected');
      this.#channel.send(message, (error) => {
        if (error) failed(error);
      });
    } catch (error) {
      failed(error as Error);
    }
  }

  #message = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    const message = value as Message;
    if ('ok' in message) {
      this.#pending.get(message.id)?.(message);
      return;
    }
    if (!('id' in message)) {
      if (message.type === 'hello' || message.type === 'stderr')
        this.#notification?.(message);
      return;
    }
    const { id, type, body } = message;
    const handlers = this.handlers;
    const handle = handlers && Object.hasOwn(handlers, type) && handlers[type];
    void Promise.resolve()
      .then(() => {
        if (!handle) throw new Error('Update request unavailable: ' + type);
        return handle(body);
      })
      .then(
        (body) => this.#send({ id, ok: true, body }),
        (error: unknown) =>
          this.#send({
            id,
            ok: false,
            error:
              error instanceof Error ? error.message : 'Update request failed',
          }),
      );
  };

  notify(message: Notification) {
    this.#send(message);
  }

  request<K extends keyof Outgoing & string>(
    type: K,
    body: Outgoing[K][0],
    signal = AbortSignal.timeout(5_000),
  ): Promise<Outgoing[K][1]> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const id = randomUUID();
      const clean = () => {
        this.#pending.delete(id);
        signal.removeEventListener('abort', abort);
      };
      const fail = (error: unknown) => {
        clean();
        reject(error);
      };
      const abort = () => fail(signal.reason);
      this.#pending.set(id, (response) => {
        if (!response?.ok) {
          fail(
            new Error(response?.error ?? 'Update IPC channel is disconnected'),
          );
          return;
        }
        clean();
        resolve(response.body as Outgoing[K][1]);
      });
      signal.addEventListener('abort', abort, { once: true });
      this.#send({ id, type, body }, fail);
    });
  }

  close = () => {
    this.#closed = true;
    this.#channel.off('message', this.#message);
    this.#channel.off('disconnect', this.close);
    for (const receive of this.#pending.values()) receive();
  };
}

export type GatewayConnection = Peer<GatewayRequests, LauncherRequests> & {
  hello: LauncherHello;
};

export async function connectToLauncher(
  channel: Channel = process,
  signal = AbortSignal.timeout(5_000),
): Promise<GatewayConnection | undefined> {
  if (
    typeof channel.send !== 'function' ||
    !channel.connected ||
    signal.aborted
  )
    return;
  const hello = Promise.withResolvers<LauncherHello | undefined>();
  const peer = new Peer<GatewayRequests, LauncherRequests>(
    channel,
    (message) => {
      if (
        message.type === 'hello' &&
        typeof message.sha === 'string' &&
        typeof message.bootloaderOutdated === 'boolean'
      )
        hello.resolve({
          sha: message.sha,
          bootloaderOutdated: message.bootloaderOutdated,
          ...(isUpdateSource(message.source) && {
            source: { url: message.source.url, branch: message.source.branch },
          }),
        });
    },
  );
  const unavailable = () => hello.resolve(undefined);
  channel.on('disconnect', unavailable);
  signal.addEventListener('abort', unavailable, { once: true });
  try {
    const greeting = await hello.promise;
    if (greeting && peer.connected)
      return Object.assign(peer, { hello: greeting });
    peer.close();
  } finally {
    channel.off('disconnect', unavailable);
    signal.removeEventListener('abort', unavailable);
  }
}

function isUpdateSource(value: unknown): value is UpdateSource {
  if (typeof value !== 'object' || value === null) return false;
  const { branch, url } = value as Record<string, unknown>;
  return typeof branch === 'string' && typeof url === 'string';
}

export function connectToGateway(
  child: Channel,
  hello: LauncherHello,
  handlers: Handlers<LauncherRequests>,
  stderr: (text: string) => void,
) {
  const peer = new Peer<LauncherRequests, GatewayRequests>(child, (message) => {
    if (message.type === 'stderr') stderr(message.text);
  });
  peer.handlers = handlers;
  peer.notify({ type: 'hello', ...hello });
  return peer;
}
