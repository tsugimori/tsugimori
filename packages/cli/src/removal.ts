import type { Gateway, RemovalPlan, RemovalTarget } from '@tsugimori/core';
import type { Server, Socket } from 'node:net';

import {
  formatRemovalPlan,
  removalMessages,
  SetupError,
} from '@tsugimori/core';
import {
  lstat,
  mkdir,
  open as openFile,
  realpath,
  unlink,
} from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import { terminalIO } from './setup.ts';

type WebhookInfo = ReturnType<Gateway['webhookInfo']>;
type PromptReport = Awaited<ReturnType<Gateway['promptReport']>>;
type DoctorReport = Awaited<ReturnType<Gateway['doctor']>>;
type SpeedReport = ReturnType<Gateway['speedReport']>;

interface Controller {
  /** Runs the requester's `write` and the reload as one config update. */
  activateLogin?(
    target: RemovalTarget,
    restoring: boolean,
    write: () => Promise<boolean>,
  ): Promise<void>;
  doctor?(): Promise<DoctorReport>;
  execute(plan: RemovalPlan): Promise<string>;
  /** Logs an unexpected request failure in full; the requester sees a short message. */
  logError?(event: string, error: unknown): void;
  plan(target: RemovalTarget): Promise<RemovalPlan>;
  promptReport?(): Promise<PromptReport>;
  /** A one-use code for a runner on this host (`install.sh`). */
  runnerPairing?(): Promise<RunnerPairing>;
  speedReport?(days: number): Promise<SpeedReport>;
  webhookInfo?(platformId?: string): Promise<WebhookInfo>;
}

export interface RunnerPairing {
  code: string;
  id: string;
  url: string;
}

type Response =
  | { locale: RemovalPlan['locale']; plan: string }
  | { error: string }
  | { doctor: DoctorReport }
  | { promptReport: PromptReport }
  | { speedReport: SpeedReport }
  | { runnerPairing: RunnerPairing }
  | { result: string }
  | { webhook: WebhookInfo }
  | { activated: true }
  /** Asks the requester to write its login; it answers `written` or `error`. */
  | { write: true };

type SocketClaim =
  | { close?: never; socket: Socket }
  | { close(): Promise<void>; socket?: never };

function errorCode(error: unknown, code: string) {
  return error instanceof Error && 'code' in error && error.code === code;
}

function open(path: string) {
  return new Promise<Socket>((resolve, reject) => {
    const socket = createConnection(path);
    socket.once('error', reject);
    socket.once('connect', () => resolve(socket));
  });
}

function listen(server: Server, path: string) {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

async function endpoint(workspace: string, create = true) {
  const root = await realpath(workspace);
  const data = join(root, 'data');
  if (create) await mkdir(data, { recursive: true, mode: 0o700 });
  if ((await realpath(data)) !== data)
    throw new SetupError(
      'The workspace data directory must not be a symbolic link.',
    );
  const directory = join(data, 'run');
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0
  )
    throw new SetupError(
      'The workspace gateway socket directory must belong to the current user and have mode 0700.',
    );
  const path = join(directory, 'gateway.sock');
  // A pathname UNIX socket has a short, platform-specific limit. Reject it before listen can truncate it.
  if (Buffer.byteLength(path) < 104) return { path };
  if (process.platform !== 'linux')
    throw new SetupError(
      'The workspace path is too long for its local gateway socket.',
    );
  const directoryHandle = await openFile(directory, 'r');
  return {
    directoryHandle,
    path: `/proc/self/fd/${directoryHandle.fd}/gateway.sock`,
  };
}

function removeTarget(target: unknown): RemovalTarget {
  if (
    !target ||
    typeof target !== 'object' ||
    !('category' in target) ||
    (target.category !== 'agent' && target.category !== 'platform') ||
    !('id' in target) ||
    typeof target.id !== 'string' ||
    target.id.length > 512
  )
    throw new SetupError('Invalid removal target.');
  return { category: target.category, id: target.id };
}

async function serve(socket: Socket, controller: Controller) {
  const input = createInterface({ input: socket, crlfDelay: Infinity });
  const lines = input[Symbol.asyncIterator]();
  socket.setTimeout(10 * 60_000, () => socket.destroy());
  let response: Response;
  try {
    const request = await lines.next();
    if (request.done) return;
    const payload: unknown = JSON.parse(request.value);
    if (
      payload &&
      typeof payload === 'object' &&
      'action' in payload &&
      payload.action === 'webhook-status' &&
      controller.webhookInfo
    ) {
      const id =
        'platformId' in payload && typeof payload.platformId === 'string'
          ? payload.platformId
          : undefined;
      socket.end(
        JSON.stringify({ webhook: await controller.webhookInfo(id) }) + '\n',
      );
      return;
    }
    if (
      payload &&
      typeof payload === 'object' &&
      'action' in payload &&
      payload.action === 'doctor' &&
      controller.doctor
    ) {
      socket.end(JSON.stringify({ doctor: await controller.doctor() }) + '\n');
      return;
    }
    if (
      payload &&
      typeof payload === 'object' &&
      'action' in payload &&
      payload.action === 'prompt-report'
    ) {
      const response: Response = controller.promptReport
        ? { promptReport: await controller.promptReport() }
        : { error: 'The running gateway does not provide prompt reports.' };
      socket.end(JSON.stringify(response) + '\n');
      return;
    }
    if (
      payload &&
      typeof payload === 'object' &&
      'action' in payload &&
      payload.action === 'speed-report'
    ) {
      const days =
        'days' in payload && typeof payload.days === 'number'
          ? reportDays(payload.days)
          : undefined;
      const response: Response = !days
        ? { error: 'Invalid number of days.' }
        : controller.speedReport
          ? { speedReport: await controller.speedReport(days) }
          : { error: 'The running gateway does not provide speed reports.' };
      socket.end(JSON.stringify(response) + '\n');
      return;
    }
    if (
      payload &&
      typeof payload === 'object' &&
      'action' in payload &&
      payload.action === 'runner-pairing'
    ) {
      const response: Response = controller.runnerPairing
        ? { runnerPairing: await controller.runnerPairing() }
        : { error: 'The running gateway does not pair runners.' };
      socket.end(JSON.stringify(response) + '\n');
      return;
    }
    if (
      payload &&
      typeof payload === 'object' &&
      'action' in payload &&
      payload.action === 'activate-login' &&
      'target' in payload &&
      controller.activateLogin
    ) {
      await controller.activateLogin(
        removeTarget(payload.target),
        'restoring' in payload && payload.restoring === true,
        async () => {
          socket.write(JSON.stringify({ write: true }) + '\n');
          const reply = await lines.next();
          if (reply.done)
            throw new SetupError('The setup closed the login connection.');
          const answer: unknown = JSON.parse(reply.value);
          if (answer && typeof answer === 'object' && 'written' in answer)
            return answer.written === true;
          throw new SetupError(
            answer &&
              typeof answer === 'object' &&
              'error' in answer &&
              typeof answer.error === 'string'
              ? answer.error
              : 'The setup could not save the login.',
          );
        },
      );
      socket.end(JSON.stringify({ activated: true }) + '\n');
      return;
    }
    const plan = await controller.plan(removeTarget(payload));
    const preview: Response = {
      plan: formatRemovalPlan(plan),
      locale: plan.locale,
    };
    socket.write(JSON.stringify(preview) + '\n');
    const answer = await lines.next();
    if (answer.done) return;
    socket.setTimeout(0);
    response = {
      result:
        answer.value === 'yes'
          ? await controller.execute(plan)
          : removalMessages(plan.locale).cancelled,
    };
  } catch (error) {
    if (!(error instanceof SetupError))
      controller.logError?.('removal.request_failed', error);
    response = {
      error:
        error instanceof SetupError
          ? error.message
          : 'Unable to complete removal through the running gateway.',
    };
  } finally {
    input.close();
  }
  socket.end(JSON.stringify(response) + '\n');
}

// The listening socket also serializes gateway startup with standalone removals.
async function claimSocket(
  path: string,
  controller?: Controller,
): Promise<SocketClaim> {
  const clients = new Set<Socket>();
  const server = createServer((socket) => {
    socket.on('error', () => socket.destroy());
    if (!controller) {
      socket.end(
        JSON.stringify({ error: 'A standalone removal is in progress.' }) +
          '\n',
      );
      return;
    }
    clients.add(socket);
    socket.once('close', () => clients.delete(socket));
    void serve(socket, controller).catch((error: unknown) => {
      controller.logError?.('removal.socket_failed', error);
      socket.destroy();
    });
  });
  try {
    await listen(server, path);
  } catch (error) {
    if (!errorCode(error, 'EADDRINUSE')) throw error;
    const stale = await lstat(path).catch((error: unknown) => {
      if (!errorCode(error, 'ENOENT')) throw error;
    });
    if (!stale) return claimSocket(path, controller);
    if (!stale.isSocket())
      throw new SetupError('The workspace gateway socket path is occupied.');
    try {
      return { socket: await open(path) };
    } catch (connectError) {
      if (
        !errorCode(connectError, 'ECONNREFUSED') &&
        !errorCode(connectError, 'ENOENT')
      )
        throw connectError;
    }
    const current = await lstat(path).catch((error: unknown) => {
      if (!errorCode(error, 'ENOENT')) throw error;
    });
    if (current?.ino === stale.ino && current.dev === stale.dev)
      await unlink(path).catch((error: unknown) => {
        if (!errorCode(error, 'ENOENT')) throw error;
      });
    return claimSocket(path, controller);
  }
  return {
    close: async () => {
      for (const client of clients) client.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

async function claim(
  workspace: string,
  controller?: Controller,
): Promise<SocketClaim> {
  const { directoryHandle, path } = await endpoint(workspace);
  try {
    const claimed = await claimSocket(path, controller);
    if (claimed.socket) {
      await directoryHandle?.close();
      return claimed;
    }
    return {
      close: async () => {
        try {
          await claimed.close();
        } finally {
          await directoryHandle?.close();
        }
      },
    };
  } catch (error) {
    await directoryHandle?.close();
    throw error;
  }
}

export async function listenForRemoval(
  workspace: string,
  controller: Controller,
) {
  const claimed = await claim(workspace, controller);
  if (claimed.socket) {
    claimed.socket.destroy();
    throw new SetupError(
      'A gateway or removal is already active in this workspace.',
    );
  }
  return claimed.close;
}

/** Connects to the running gateway; undefined when none runs. */
async function connectGateway(workspace: string) {
  try {
    const { directoryHandle, path } = await endpoint(workspace, false);
    try {
      return await open(path);
    } finally {
      await directoryHandle?.close();
    }
  } catch (error) {
    if (errorCode(error, 'ENOENT') || errorCode(error, 'ECONNREFUSED')) return;
    throw error;
  }
}

async function requestGateway(
  workspace: string,
  payload: object,
  timeout: number,
  signal?: AbortSignal,
): Promise<Response | undefined> {
  const socket = await connectGateway(workspace);
  if (!socket) return;
  const input = createInterface({ input: socket, crlfDelay: Infinity });
  socket.setTimeout(timeout, () => socket.destroy());
  const abort = () => socket.destroy();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    signal?.throwIfAborted();
    socket.write(JSON.stringify(payload) + '\n');
    const line = await input[Symbol.asyncIterator]().next();
    signal?.throwIfAborted();
    return line.done
      ? { error: 'Gateway did not respond' }
      : JSON.parse(line.value);
  } finally {
    signal?.removeEventListener('abort', abort);
    input.close();
    socket.destroy();
  }
}

export async function readGatewayWebhook(
  workspace: string,
  platformId?: string,
) {
  const response = await requestGateway(
    workspace,
    { action: 'webhook-status', platformId },
    2_000,
  );
  if (!response || 'webhook' in response) return response?.webhook;
  throw new SetupError(
    'Could not read webhook status from the running gateway.',
  );
}

export async function runGatewayDoctor(workspace: string) {
  const response = await requestGateway(
    workspace,
    { action: 'doctor' },
    600_000,
  );
  if (!response || 'doctor' in response) return response?.doctor;
  throw new SetupError('Could not run doctor through the running gateway.');
}

export async function readGatewayPromptReport(workspace: string) {
  const response = await requestGateway(
    workspace,
    { action: 'prompt-report' },
    10_000,
  );
  if (!response)
    throw new SetupError(
      'Start the gateway in this workspace before running a prompt report.',
    );
  if ('promptReport' in response) return response.promptReport;
  throw new SetupError(
    'Could not read the prompt report from the running gateway.',
  );
}

/** Accepts a whole number of days from 1 to 365. */
export function reportDays(value: number) {
  return Number.isInteger(value) && value >= 1 && value <= 365
    ? value
    : undefined;
}

export async function readGatewaySpeedReport(
  workspace: string,
  days: number,
): Promise<SpeedReport> {
  const response = await requestGateway(
    workspace,
    { action: 'speed-report', days },
    60_000,
  );
  if (!response)
    throw new SetupError(
      'Start the gateway in this workspace before running a speed report.',
    );
  if ('speedReport' in response) return response.speedReport;
  throw new SetupError(
    'error' in response
      ? response.error
      : 'Could not read the speed report from the running gateway.',
  );
}

/**
 * Asks the gateway of this workspace for a runner pairing over loopback.
 * Waits up to `waitMs` for a gateway that is still starting.
 */
export async function requestRunnerPairing(
  workspace: string,
  waitMs = 120_000,
): Promise<RunnerPairing> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const response = await requestGateway(
      workspace,
      { action: 'runner-pairing' },
      30_000,
    ).catch((error: unknown) => {
      if (Date.now() >= deadline) throw error;
    });
    if (response && 'runnerPairing' in response) return response.runnerPairing;
    if (response && 'error' in response) throw new SetupError(response.error);
    if (Date.now() >= deadline)
      throw new SetupError(
        'The gateway in this workspace is not running, so the runner cannot pair.',
      );
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

/**
 * Lets the running gateway run `write` and its reload as one config update, so
 * its config watcher never applies the files in between. Without a gateway,
 * `write` runs here and the result is false.
 */
export async function activateGatewayLogin(
  workspace: string,
  target: RemovalTarget,
  signal: AbortSignal | undefined,
  write: () => Promise<boolean>,
) {
  const socket = await connectGateway(workspace);
  if (!socket) {
    await write();
    return false;
  }
  const input = createInterface({ input: socket, crlfDelay: Infinity });
  const lines = input[Symbol.asyncIterator]();
  socket.setTimeout(30_000, () => socket.destroy());
  const abort = () => socket.destroy();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    signal?.throwIfAborted();
    socket.write(
      JSON.stringify({ action: 'activate-login', target, restoring: !signal }) +
        '\n',
    );
    for (;;) {
      const line = await lines.next();
      signal?.throwIfAborted();
      if (line.done) throw new SetupError('Gateway did not respond');
      const response: Response = JSON.parse(line.value);
      if ('activated' in response) return true;
      if (!('write' in response))
        throw new SetupError(
          'error' in response
            ? response.error
            : 'Could not activate the login in the running gateway.',
        );
      let written: boolean;
      try {
        written = await write();
      } catch (error) {
        // Wait until the gateway ends its config update before rolling back.
        socket.write(
          JSON.stringify({ error: 'The setup could not save the login.' }) +
            '\n',
        );
        await lines.next();
        throw error;
      }
      socket.write(JSON.stringify({ written }) + '\n');
    }
  } finally {
    signal?.removeEventListener('abort', abort);
    input.close();
    socket.destroy();
  }
}

async function confirm(locale: RemovalPlan['locale'], yes: boolean) {
  if (yes) return true;
  const terminal = terminalIO();
  try {
    const text =
      locale === 'zh-TW'
        ? '輸入 yes 以刪除，其他輸入會取消。'
        : 'Type yes to delete. Any other answer cancels.';
    return (await terminal.prompt({ text })).trim() === 'yes';
  } catch (error) {
    if (!terminal.signal.aborted && !terminal.cancelSignal.aborted) throw error;
    return false;
  } finally {
    terminal.close();
  }
}

async function remoteRemove(
  socket: Socket,
  target: RemovalTarget,
  yes: boolean,
) {
  const input = createInterface({ input: socket, crlfDelay: Infinity });
  const lines = input[Symbol.asyncIterator]();
  const next = async (): Promise<Response> => {
    const { value, done } = await lines.next();
    if (done)
      throw new SetupError('The gateway closed the removal connection.');
    return JSON.parse(value);
  };
  try {
    socket.write(JSON.stringify(target) + '\n');
    const preview = await next();
    if ('error' in preview) throw new SetupError(preview.error);
    if (!('plan' in preview))
      throw new SetupError('The gateway did not return a removal plan.');
    console.log(preview.plan);
    socket.write(
      ((await confirm(preview.locale, yes)) ? 'yes' : 'cancel') + '\n',
    );
    const outcome = await next();
    if ('error' in outcome) throw new SetupError(outcome.error);
    if (!('result' in outcome))
      throw new SetupError('The gateway did not return a removal result.');
    console.log(outcome.result);
  } finally {
    input.close();
    socket.destroy();
  }
}

export async function runRemoval(
  workspace: string,
  target: RemovalTarget,
  yes: boolean,
  offline: (
    confirmPlan: (plan: RemovalPlan) => Promise<boolean>,
  ) => Promise<void>,
) {
  const claimed = await claim(workspace);
  if (claimed.socket) return remoteRemove(claimed.socket, target, yes);
  try {
    await offline(async (plan) => {
      console.log(formatRemovalPlan(plan));
      return confirm(plan.locale, yes);
    });
  } finally {
    await claimed.close();
  }
}
