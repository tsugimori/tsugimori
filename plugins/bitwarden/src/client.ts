import {
  credentialDirectory,
  namedCredentialStore,
  ToolFailure,
} from '@tsugimori/plugin-sdk';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export const credentialNames = [
  'client_id',
  'client_secret',
  'password',
] as const;

export function validCredential(value: string | undefined): value is string {
  return Boolean(value?.trim() && !value.includes('\0'));
}

export function runtimePath(workspace: string) {
  return resolve(workspace, '..', 'runtime', 'bitwarden');
}

export function managedBinary(workspace: string) {
  return join(runtimePath(workspace), 'node_modules', '.bin', 'bw');
}

export interface VaultLogin {
  password?: string;
  username?: string;
}

class BitwardenCommandError extends Error {
  readonly locked: boolean;
  readonly loggedOut: boolean;

  constructor(stderr: string) {
    super('Bitwarden command failed');
    this.locked =
      /vault is locked|(?:session|key).{0,40}(?:expired|invalid)|(?:expired|invalid).{0,40}(?:session|key)/iu.test(
        stderr,
      );
    this.loggedOut = /not logged in/iu.test(stderr);
  }
}

function vaultLogins(value: unknown): VaultLogin[] {
  if (!Array.isArray(value)) throw new Error('Invalid Bitwarden response');
  return (value as unknown[]).flatMap((item) => {
    if (
      !item ||
      typeof item !== 'object' ||
      !('login' in item) ||
      !item.login ||
      typeof item.login !== 'object'
    )
      return [];
    const { login } = item;
    const username =
      'username' in login && typeof login.username === 'string'
        ? login.username
        : undefined;
    const password =
      'password' in login && typeof login.password === 'string'
        ? login.password
        : undefined;
    return username || password ? [{ username, password }] : [];
  });
}

export class Bitwarden {
  readonly #workspace: string;
  readonly #store;
  #queue = Promise.resolve();
  #account?: { server?: string; version: string };
  #session?: string;
  #lastSync = -Infinity;

  constructor(workspace: string) {
    this.#workspace = workspace;
    this.#store = namedCredentialStore(workspace, 'plugin', 'bitwarden');
  }

  async configured() {
    const saved = await this.#store.read();
    return credentialNames.every((name) => validCredential(saved?.[name]));
  }

  #serialize<T>(run: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(run);
    this.#queue = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  #run(
    data: string,
    args: string[],
    env: Record<string, string | undefined>,
    warn: (step: string, reason: string) => void,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const local = managedBinary(this.#workspace);
    return new Promise<string>((resolve, reject) => {
      const child = execFile(
        existsSync(local) ? local : 'bw',
        [...args, '--nointeraction'],
        {
          env: {
            BITWARDENCLI_APPDATA_DIR: data,
            HOME: process.env.HOME,
            LANG: 'C.UTF-8',
            PATH: process.env.PATH,
            ...env,
          },
          killSignal: 'SIGKILL',
          maxBuffer: 16 * 1024 * 1024,
          timeout: 15_000,
        },
        (error, stdout, stderr) => {
          signal.removeEventListener('abort', stop);
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          if (!error) {
            resolve(stdout);
            return;
          }
          const failure = new BitwardenCommandError(stderr);
          // A failed CLI command can print vault data or a newly issued session.
          if (!failure.locked)
            warn(
              args[0]!,
              failure.loggedOut ? 'CLI is signed out' : 'CLI command failed',
            );
          reject(failure);
        },
      );
      const stop = () => child.kill('SIGKILL');
      child.stdin?.end();
      signal.addEventListener('abort', stop, { once: true });
    });
  }

  list(
    origin: string,
    server: string | undefined,
    signal: AbortSignal,
    warn: (step: string, reason: string) => void,
  ) {
    return this.#serialize(async () => {
      try {
        signal.throwIfAborted();
        const stored = await this.#store.readVersion();
        const {
          client_id: clientId,
          client_secret: clientSecret,
          password,
        } = stored?.value ?? {};
        if (
          !stored ||
          !validCredential(clientId) ||
          !validCredential(clientSecret) ||
          !validCredential(password)
        )
          throw new ToolFailure('Bitwarden is not set up');
        const { version } = stored;
        const directory = runtimePath(this.#workspace);
        await mkdir(resolve(directory, '..'), { recursive: true, mode: 0o700 });
        const home = await credentialDirectory(
          this.#workspace,
          directory,
        )(true);
        const data = await credentialDirectory(
          this.#workspace,
          join(home, 'data'),
        )(true);
        const run = (args: string[], env = {}) =>
          this.#run(data, args, env, warn, signal);
        const unlock = async () => {
          this.#session = undefined;
          const session = (
            await run(['unlock', '--passwordenv', 'BW_PASSWORD', '--raw'], {
              BW_PASSWORD: password,
            })
          ).trim();
          if (!session || /\s/u.test(session))
            throw new Error('Missing Bitwarden session');
          this.#session = session;
        };
        const account = this.#account;
        if (account?.version !== version || account.server !== server) {
          this.#account = undefined;
          this.#session = undefined;
          const status = JSON.parse(await run(['status'])) as {
            serverUrl?: string;
            status?: string;
          };
          if (status.status === 'locked' || status.status === 'unlocked')
            await run(['logout']);
          if (server || status.serverUrl)
            await run(['config', 'server', server ?? 'null']);
          await run(['login', '--apikey'], {
            BW_CLIENTID: clientId,
            BW_CLIENTSECRET: clientSecret,
          });
          this.#account = { server, version };
        }
        if (!this.#session) await unlock();
        const withSession = (args: string[]) =>
          run(args, { BW_SESSION: this.#session });
        try {
          const now = performance.now();
          if (now - this.#lastSync >= 60_000) {
            this.#lastSync = now;
            try {
              await withSession(['sync']);
            } catch (error) {
              if (!(error instanceof BitwardenCommandError) || !error.locked)
                throw error;
              await unlock();
            }
          }
          const list = () => withSession(['list', 'items', '--url', origin]);
          let output: string;
          try {
            output = await list();
          } catch (error) {
            if (!(error instanceof BitwardenCommandError) || !error.locked)
              throw error;
            await unlock();
            output = await list();
          }
          return vaultLogins(JSON.parse(output));
        } catch (error) {
          if (error instanceof BitwardenCommandError) {
            if (error.locked) this.#session = undefined;
            if (error.loggedOut) this.#account = undefined;
          }
          throw error;
        }
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ToolFailure) throw error;
        throw new ToolFailure('Bitwarden unavailable');
      }
    });
  }
}
