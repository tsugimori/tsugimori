import {
  credentialDirectory,
  namedCredentialStore,
  ToolFailure,
} from '@tsugimori/plugin-sdk';
import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { installedBinary, managedBinary, runtimePath } from './install.ts';

export const credentialNames = [
  'client_id',
  'client_secret',
  'password',
] as const;

export function validCredential(value: string | undefined): value is string {
  return Boolean(value?.trim() && !value.includes('\0'));
}

interface VaultLogin {
  id?: string;
  password?: string;
  totp?: string;
  username?: string;
}

interface VaultOptions {
  server?: string;
  version?: string;
  warn(step: string, reason: string): void;
}

interface TotpClock {
  now(): number;
  wait(ms: number, signal: AbortSignal): Promise<void>;
}

const systemClock: TotpClock = {
  now: () => Date.now(),
  wait: (ms, signal) => delay(ms, undefined, { signal }),
};

function totpPeriod(secret: string) {
  const uri = /^otpauth:\/\//iu.test(secret) ? URL.parse(secret) : null;
  const seconds = Number(uri?.searchParams.get('period'));
  const ms = seconds * 1_000;
  return Number.isSafeInteger(ms) && ms > 0 ? ms : 30_000;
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
    const id =
      'id' in item && typeof item.id === 'string' ? item.id : undefined;
    const username =
      'username' in login && typeof login.username === 'string'
        ? login.username
        : undefined;
    const password =
      'password' in login && typeof login.password === 'string'
        ? login.password
        : undefined;
    const totp =
      'totp' in login && typeof login.totp === 'string'
        ? login.totp
        : undefined;
    return username || password || totp
      ? [{ id, username, password, totp }]
      : [];
  });
}

export class Bitwarden {
  readonly #workspace: string;
  readonly #store;
  readonly #clock: TotpClock;
  #queue = Promise.resolve();
  #account?: { server?: string; version: string };
  #session?: string;
  #lastSync = -Infinity;

  constructor(workspace: string, clock = systemClock) {
    this.#workspace = workspace;
    this.#store = namedCredentialStore(workspace, 'plugin', 'bitwarden');
    this.#clock = clock;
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
    binary: string,
    data: string,
    args: string[],
    env: Record<string, string | undefined>,
    warn: (step: string, reason: string) => void,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    return new Promise<string>((resolve, reject) => {
      const child = execFile(
        binary,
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

  #read<T>(
    args: string[],
    { server, version: cliVersion, warn }: VaultOptions,
    signal: AbortSignal,
    parse: (output: string) => T,
    failure: string,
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
        const local = cliVersion && managedBinary(this.#workspace, cliVersion);
        const binary = local && (await installedBinary(local)) ? local : 'bw';
        const run = (args: string[], env = {}) =>
          this.#run(binary, data, args, env, warn, signal);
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
          if (args[0] === 'list' && now - this.#lastSync >= 60_000) {
            this.#lastSync = now;
            try {
              await withSession(['sync']);
            } catch (error) {
              if (!(error instanceof BitwardenCommandError) || !error.locked)
                throw error;
              await unlock();
            }
          }
          let output: string;
          try {
            output = await withSession(args);
          } catch (error) {
            if (!(error instanceof BitwardenCommandError) || !error.locked)
              throw error;
            await unlock();
            output = await withSession(args);
          }
          return parse(output);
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
        throw new ToolFailure(failure);
      }
    });
  }

  list(origin: string, options: VaultOptions, signal: AbortSignal) {
    return this.#read(
      ['list', 'items', '--url', origin],
      options,
      signal,
      (output) => vaultLogins(JSON.parse(output)),
      'Bitwarden unavailable',
    );
  }

  async getTotp(
    { id, totp }: VaultLogin,
    options: VaultOptions,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    if (!totp) throw new ToolFailure('The vault item has no TOTP secret');
    if (!id) throw new ToolFailure('The vault item has no Bitwarden item ID');

    const get = () =>
      this.#read(
        ['get', 'totp', id],
        options,
        signal,
        (output) => {
          const code = output.trim();
          if (!/^[A-Za-z0-9]{5,10}$/u.test(code))
            throw new ToolFailure('Bitwarden did not return a valid TOTP code');
          return code;
        },
        'Bitwarden could not provide a TOTP code',
      );
    const period = totpPeriod(totp);
    const started = this.#clock.now();
    const code = await get();
    const now = this.#clock.now();
    const remaining = period - (now % period);
    if (remaining < 5_000) {
      await this.#clock.wait(remaining, signal);
      signal.throwIfAborted();
      return get();
    }
    // If the command straddled a boundary, its output may be from the last period.
    return Math.floor(started / period) === Math.floor(now / period)
      ? code
      : get();
  }
}
