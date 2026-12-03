import type { IncomingMessage } from 'node:http';

import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { join } from 'node:path';

export const deploymentAction = 'system.deploy_update';
export const githubUpdatePath = '/webhooks/github/update';
export const defaultUpdateBranch = 'main';

export interface UpdateProposal {
  from: string;
  migrations: boolean;
  requesterTask?: string;
  subjects: string[];
  to: string;
}

export interface UpdateNotice {
  approvalId: string;
  outcome: 'deployed' | 'rolled_back';
  reason?: string;
  sha: string;
}

export interface UpdateStatus {
  agents: { attached: boolean; id: string }[];
  platforms: { attached: boolean; id: string }[];
  schemaMatches: boolean;
  sha: string;
}

export type ApprovalState =
  { status: 'pending' | 'ended' } | { decidedAt: number; status: 'approved' };

export type DrainResult = { database: string } | { busy: true };

type Routes = {
  '/admin/status': [undefined, UpdateStatus];
  '/approval': [UpdateProposal, { expiresAt: number; id: string }];
  '/approval/status': [{ id: string }, ApprovalState];
  '/check': [{ requesterTask?: string }, { status: 'checking' }];
  '/drain': [{ id: string; sha: string }, DrainResult];
  '/report': [
    { approvalId?: string; requesterTask?: string; text: string },
    void,
  ];
  '/resume': [undefined, void];
};

type Handler<K extends keyof Routes> = (
  body: Routes[K][0],
) => Routes[K][1] | Promise<Routes[K][1]>;
type Handlers = { [K in keyof Routes]?: Handler<K> };

export function hasCode(error: unknown, code: string) {
  return error instanceof Error && 'code' in error && error.code === code;
}

export function isSha(value: string) {
  return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
}

export async function readOptional<T>(read: () => Promise<T>) {
  try {
    return await read();
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }
}

export async function atomicWrite(path: string, value: string) {
  const temp = path + '.' + randomUUID();
  try {
    await writeFile(temp, value, { flag: 'wx', mode: 0o600, flush: true });
    await rename(temp, path);
  } finally {
    await readOptional(() => unlink(temp));
  }
}

export function readUpdateFile<T>(path: string): Promise<T | undefined> {
  return readOptional(
    async () => JSON.parse(await readFile(path, 'utf8')) as T,
  );
}

export async function updateDirectory(workspace: string) {
  const data = join(await realpath(workspace), 'data');
  await mkdir(data, { recursive: true, mode: 0o700 });
  if ((await realpath(data)) !== data)
    throw new Error('The workspace data directory must not be a symbolic link');
  const directory = join(data, '.update');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o777) !== 0o700
  )
    throw new Error(
      'The update directory must belong to the service user and have mode 0700',
    );
  return directory;
}

type Endpoint = 'gateway' | 'updater';

async function socketAddress(directory: string, endpoint: Endpoint) {
  const name = endpoint + '.sock';
  const path = join(directory, name);
  if (Buffer.byteLength(path) < 104) return { path };
  if (process.platform !== 'linux')
    throw new Error('The update socket path is too long');
  const handle = await open(directory);
  return { handle, path: '/proc/self/fd/' + handle.fd + '/' + name };
}

async function json(stream: IncomingMessage) {
  let body = '';
  stream.setEncoding('utf8');
  for await (const chunk of stream) {
    body += chunk;
    if (body.length > 128 * 1024) throw new Error('Update message too large');
  }
  return body ? JSON.parse(body) : undefined;
}

export async function updateRequest<K extends keyof Routes>(
  directory: string,
  endpoint: Endpoint,
  route: K,
  body: Routes[K][0],
  signal = AbortSignal.timeout(5_000),
): Promise<Routes[K][1]> {
  const { handle, path } = await socketAddress(directory, endpoint);
  try {
    return await new Promise((resolve, reject) => {
      const req = request(
        {
          method: body === undefined ? 'GET' : 'POST',
          path: route,
          signal,
          socketPath: path,
        },
        (res) => {
          void json(res).then((value) => {
            if (res.statusCode === 200) resolve(value);
            else
              reject(
                new Error(value?.error ?? 'Update service did not respond'),
              );
          }, reject);
        },
      );
      req.once('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  } finally {
    await handle?.close();
  }
}

export async function listenForUpdates(
  directory: string,
  endpoint: Endpoint,
  handlers: Handlers,
) {
  const { path, handle } = await socketAddress(directory, endpoint);
  const server = createServer((req, res) => {
    const getHandler = <K extends keyof Routes>(
      route: K,
    ): Handler<K> | undefined =>
      Object.hasOwn(handlers, route) ? handlers[route] : undefined;
    const run = getHandler(req.url as keyof Routes);
    if (!run || (req.method !== 'GET' && req.method !== 'POST')) {
      res.writeHead(404).end();
      return;
    }
    void json(req)
      .then((value) => run(value))
      .then(
        (value) => res.writeHead(200).end(JSON.stringify(value)),
        (error: unknown) =>
          res.writeHead(500).end(
            JSON.stringify({
              error:
                error instanceof Error
                  ? error.message
                  : 'Update request failed',
            }),
          ),
      );
  });
  server.requestTimeout = 30_000;
  const listen = () =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => {
        server.off('error', reject);
        resolve();
      });
    });
  try {
    try {
      await listen();
    } catch (error) {
      if (!hasCode(error, 'EADDRINUSE')) throw error;
      server.removeAllListeners('error');
      const stale = await lstat(path);
      if (!stale.isSocket()) throw error;
      const refused = await updateRequest(
        directory,
        endpoint,
        '/admin/status',
        undefined,
      ).then(
        () => false,
        (error) => hasCode(error, 'ECONNREFUSED'),
      );
      if (!refused) throw error;
      const current = await lstat(path);
      if (current.dev !== stale.dev || current.ino !== stale.ino) throw error;
      await unlink(path);
      await listen();
    }
  } catch (error) {
    await handle?.close();
    throw error;
  }
  return async () => {
    const close = new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    server.closeAllConnections();
    try {
      await close;
    } finally {
      await handle?.close();
    }
  };
}
