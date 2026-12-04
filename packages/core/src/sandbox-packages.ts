import type {
  ChatRef,
  SandboxPackages as Manifest,
  SandboxBackend,
  SandboxImageSpec,
} from '@tsugimori/plugin-sdk';

import { startEgressProxy } from '@tsugimori/egress';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { writeProtectedWorkspaceFile } from './workspace-files.ts';

export const baseManifestFilename = 'sandbox-packages.json';
export const chatManifestsFilename = 'sandbox-chat-packages.json';
export const defaultIdleMinutes = 10;
export const managers = ['apt', 'pip'] as const;
export type Manager = (typeof managers)[number];

const aptName = '^[a-z0-9][a-z0-9+.-]*$';
// PEP 440 release, pre-release, post-release, development and local versions.
const pipVersion = [
  '[vV]?(?:[0-9]+!)?[0-9]+(?:\\.[0-9]+)*',
  '(?:[-_.]?(?:[aA](?:[lL][pP][hH][aA])?|[bB](?:[eE][tT][aA])?|[rR][cC]|[pP][rR][eE](?:[vV][iI][eE][wW])?|[cC])[-_.]?[0-9]*)?',
  '(?:-[0-9]+|[-_.]?(?:[pP][oO][sS][tT]|[rR](?:[eE][vV])?)[-_.]?[0-9]*)?',
  '(?:[-_.]?[dD][eE][vV][-_.]?[0-9]*)?',
  '(?:\\+[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)*)?',
].join('');
const pipName =
  '^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?:==' + pipVersion + ')?$';
const patterns = { apt: aptName, pip: pipName };
const empty = (): Manifest => ({ apt: [], pip: [] });
const defaultBase: Manifest = {
  apt: 'ca-certificates curl git jq python3 python3-venv ffmpeg unzip xz-utils file'
    .split(' ')
    .sort(),
  pip: [],
};
const mirrorDomains = new Set([
  'deb.debian.org',
  'security.debian.org',
  'pypi.org',
  'files.pythonhosted.org',
]);

export const packageRequestSchema = {
  type: 'object',
  additionalProperties: false,
  properties: Object.fromEntries(
    managers.map((manager) => [
      manager,
      {
        type: 'array',
        maxItems: 20,
        items: { type: 'string', maxLength: 200, pattern: patterns[manager] },
      },
    ]),
  ),
};

export function packageName(manager: Manager, value: unknown) {
  if (
    typeof value !== 'string' ||
    value.length > 200 ||
    !new RegExp(patterns[manager], 'u').test(value) ||
    /\s/u.test(value)
  )
    throw new Error('Invalid package name');
  if (manager === 'apt') return value;
  const [name, version] = value.split('==');
  const normalized = name!.toLowerCase().replace(/[-_.]+/gu, '-');
  return version ? normalized + '==' + version : normalized;
}

function key(name: string) {
  return name.split('==', 1)[0]!;
}

function manifest(value: unknown, limit = Infinity): Manifest {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid package manifest');
  const data = value as Record<string, unknown>;
  if (Object.keys(data).some((name) => name !== 'apt' && name !== 'pip'))
    throw new Error('Invalid package manager');
  const packages = (manager: Manager) => {
    const names = Object.hasOwn(data, manager) ? data[manager] : [];
    if (!Array.isArray(names) || names.length > limit)
      throw new Error('Invalid package list');
    const unique = new Map<string, string>();
    for (const raw of names) {
      const name = packageName(manager, raw);
      if (unique.has(key(name)) && unique.get(key(name)) !== name)
        throw new Error('Conflicting package versions');
      unique.set(key(name), name);
    }
    return [...unique.values()].sort();
  };
  return { apt: packages('apt'), pip: packages('pip') };
}

export function requestedPackages(value: unknown) {
  return value === undefined ? empty() : manifest(value, 20);
}

export function hasPackages(value: Manifest) {
  return value.apt.length > 0 || value.pip.length > 0;
}

export function packageList(value: Manifest) {
  return managers
    .flatMap((manager) =>
      value[manager].length ? [manager + ' ' + value[manager].join(', ')] : [],
    )
    .join(' · ');
}

function merge(previous: Manifest, additions: Manifest): Manifest {
  const list = (manager: Manager) =>
    [
      ...new Map(
        [...previous[manager], ...additions[manager]].map((name) => [
          key(name),
          name,
        ]),
      ).values(),
    ].sort();
  return { apt: list('apt'), pip: list('pip') };
}

function missing(current: Manifest, requested: Manifest): Manifest {
  return {
    apt: requested.apt.filter((name) => !current.apt.includes(name)),
    pip: requested.pip.filter(
      (name) =>
        !current.pip.some(
          (installed) => installed === name || key(installed) === name,
        ),
    ),
  };
}

function read(path: string): unknown {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1)
      throw new Error('Expected a private package manifest');
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
}

function chatKey({ adapterId, chatId }: ChatRef) {
  return JSON.stringify([adapterId, chatId]);
}

type Status = 'unbuilt' | 'building' | 'built' | 'failed';

export class SandboxPackages {
  readonly #basePath: string;
  readonly #chatsPath: string;
  readonly #statuses = new Map<string, Status>();
  readonly #attempts = new Map<
    string,
    { base: string; status: 'building' | 'failed' }
  >();
  readonly #leased = new Map<string, number>();
  #queue = Promise.resolve();

  constructor(workspace: string) {
    this.#basePath = join(workspace, baseManifestFilename);
    this.#chatsPath = join(workspace, chatManifestsFilename);
  }

  #read() {
    const base = read(this.#basePath);
    const saved = read(this.#chatsPath);
    if (
      saved !== undefined &&
      (!saved || typeof saved !== 'object' || Array.isArray(saved))
    )
      throw new Error('Invalid chat package manifests');
    const chats = new Map(
      Object.entries(saved ?? {}).map(([key, value]) => [key, manifest(value)]),
    );
    return { base: base === undefined ? defaultBase : manifest(base), chats };
  }

  #spec(base: Manifest, chat?: Manifest): SandboxImageSpec {
    return { base, ...(chat && hasPackages(chat) && { chat }) };
  }

  status(chat: ChatRef) {
    const { base, chats } = this.#read();
    const local = chats.get(chatKey(chat)) ?? empty();
    return {
      base,
      chat: local,
      baseStatus: this.#status(this.#spec(base), ''),
      chatStatus: this.#status(this.#spec(base, local), chatKey(chat)),
    };
  }

  #status(spec: SandboxImageSpec, scope: string) {
    const attempt = this.#attempts.get(scope);
    if (attempt?.base === JSON.stringify(spec.base)) return attempt.status;
    return this.#statuses.get(JSON.stringify(spec)) ?? 'unbuilt';
  }

  covers(chat: ChatRef, requested: Manifest) {
    if (!hasPackages(requested)) return true;
    const { base, chats } = this.#read();
    return !hasPackages(
      missing(merge(base, chats.get(chatKey(chat)) ?? empty()), requested),
    );
  }

  #serial<T>(action: () => Promise<T>) {
    const job = this.#queue.then(action);
    this.#queue = job.then(
      () => {},
      () => {},
    );
    return job;
  }

  async #build(
    backend: SandboxBackend,
    spec: SandboxImageSpec,
    signal: AbortSignal,
    scope?: { key: string; previousBase: Manifest },
  ) {
    if (!backend.buildImage) throw new Error('Missing package backend');
    signal = AbortSignal.any([signal, AbortSignal.timeout(15 * 60_000)]);
    signal.throwIfAborted();
    const key = JSON.stringify({
      ...this.#spec(spec.base, spec.chat),
      ...(spec.temporary && { temporary: spec.temporary }),
    });
    this.#statuses.set(key, 'building');
    const note = (status: 'building' | 'failed') => {
      if (scope)
        this.#attempts.set(scope.key, {
          base: JSON.stringify(scope.previousBase),
          status,
        });
    };
    note('building');
    let directory: string | undefined;
    try {
      directory = await mkdtemp(join(tmpdir(), 'tsugimori-build-'));
      const socketPath = join(directory, 'proxy.sock');
      const proxy = await startEgressProxy(signal, {
        kind: 'Sandbox package build',
        allowlist: {
          allows: (host) => mirrorDomains.has(host.replace(/\.$/u, '')),
          deny() {},
          socketPath,
        },
        maxBytes: 1024 * 1024 * 1024,
      });
      try {
        const image = await backend.buildImage(spec, { signal, socketPath });
        this.#statuses.set(key, 'built');
        if (scope) this.#attempts.delete(scope.key);
        if (spec.chat) {
          this.#statuses.set(JSON.stringify(this.#spec(spec.base)), 'built');
          this.#statuses.set(
            JSON.stringify(this.#spec(spec.base, spec.chat)),
            'built',
          );
        }
        return image;
      } finally {
        proxy.close();
      }
    } catch (error) {
      this.#statuses.set(key, 'failed');
      note('failed');
      await this.#prune(backend);
      throw error;
    } finally {
      if (directory) await rm(directory, { force: true, recursive: true });
    }
  }

  async #prune(backend: SandboxBackend) {
    if (!backend.pruneImages) return;
    try {
      const { base, chats } = this.#read();
      await backend.pruneImages(
        [
          this.#spec(base),
          ...[...chats.values()].map((chat) => this.#spec(base, chat)),
        ],
        [...this.#leased.keys()],
      );
    } catch {
      // A later rebuild can collect cache entries left in use by Podman.
    }
  }

  buildBase(backend: SandboxBackend, signal: AbortSignal) {
    return this.#serial(async () => {
      const { base } = this.#read();
      await this.#build(backend, this.#spec(base), signal);
      if (read(this.#basePath) === undefined)
        writeProtectedWorkspaceFile(
          this.#basePath,
          JSON.stringify(base, null, 2) + '\n',
        );
      await this.#prune(backend);
    });
  }

  #save(base: Manifest, chats: Map<string, Manifest>, scope: 'all' | 'chat') {
    const [path, value] =
      scope === 'all'
        ? [this.#basePath, base]
        : [
            this.#chatsPath,
            Object.fromEntries(
              [...chats].filter(([, manifest]) => hasPackages(manifest)),
            ),
          ];
    writeProtectedWorkspaceFile(path, JSON.stringify(value, null, 2) + '\n');
  }

  async useImage<T>(
    backend: SandboxBackend,
    chat: ChatRef,
    signal: AbortSignal,
    use: (image?: string, ephemeral?: boolean) => Promise<T>,
    approval?: {
      current(): boolean;
      requested: Manifest;
      scope?: 'once' | 'chat' | 'all';
    },
  ) {
    if (!backend.capabilities().packages) return use();
    const lease = await this.#serial(async () => {
      signal.throwIfAborted();
      if (approval && !approval.current()) return;
      const old = this.#read();
      const id = chatKey(chat);
      const local = old.chats.get(id) ?? empty();
      const additions = approval
        ? missing(merge(old.base, local), approval.requested)
        : empty();
      const scope = approval?.scope;
      if (hasPackages(additions) && !scope) return;
      const base =
        scope === 'all' && approval
          ? merge(old.base, missing(old.base, approval.requested))
          : old.base;
      const nextChat = scope === 'chat' ? merge(local, additions) : local;
      const spec: SandboxImageSpec = { base, chat: nextChat };
      const overlay =
        scope === 'once'
          ? additions
          : scope === 'all' && approval
            ? missing(merge(base, nextChat), approval.requested)
            : empty();
      if (hasPackages(overlay)) spec.temporary = overlay;
      const image = await this.#build(backend, spec, signal, {
        key: scope === 'all' ? '' : id,
        previousBase: old.base,
      });
      if (signal.aborted || (approval && !approval.current())) {
        await this.#prune(backend);
        signal.throwIfAborted();
        return;
      }
      if (hasPackages(additions) && (scope === 'chat' || scope === 'all')) {
        old.chats.set(id, nextChat);
        this.#save(base, old.chats, scope);
      }
      this.#leased.set(image, (this.#leased.get(image) ?? 0) + 1);
      return { image, ephemeral: hasPackages(overlay) };
    });
    if (!lease) return;
    const { image, ephemeral } = lease;
    try {
      return await use(image, ephemeral);
    } finally {
      await this.#serial(async () => {
        const refs = this.#leased.get(image)!;
        if (refs === 1) this.#leased.delete(image);
        else this.#leased.set(image, refs - 1);
        await this.#prune(backend);
      });
    }
  }

  edit(
    backend: SandboxBackend,
    chat: ChatRef,
    scope: 'all' | 'chat',
    action: 'add' | 'remove',
    manager: Manager,
    name: string,
    current: () => boolean,
  ) {
    return this.#serial(async () => {
      if (!current()) return 'stale';
      const { base, chats } = this.#read();
      const id = chatKey(chat);
      const previous = scope === 'all' ? base : (chats.get(id) ?? empty());
      const next =
        action === 'add'
          ? merge(previous, { ...empty(), [manager]: [name] })
          : {
              ...previous,
              [manager]: previous[manager].filter((entry) =>
                name.includes('==') ? entry !== name : key(entry) !== name,
              ),
            };
      if (JSON.stringify(previous) === JSON.stringify(next)) return 'unchanged';
      await this.#build(
        backend,
        scope === 'all' ? this.#spec(next) : this.#spec(base, next),
        AbortSignal.timeout(15 * 60_000),
        { key: scope === 'all' ? '' : id, previousBase: base },
      );
      if (!current()) {
        await this.#prune(backend);
        return 'stale';
      }
      if (scope === 'chat') chats.set(id, next);
      this.#save(scope === 'all' ? next : base, chats, scope);
      await this.#prune(backend);
      return 'changed';
    });
  }
}
