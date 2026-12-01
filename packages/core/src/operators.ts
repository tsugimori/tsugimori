import type { ChatRef } from '@tsugimori/plugin-sdk';

import { pathId } from '@tsugimori/context';
import {
  chatConfigDirectory,
  ensureChatConfigDirectory,
} from '@tsugimori/plugin-sdk';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { join } from 'node:path';

import type { Command } from './chat-commands.ts';
import type { Logger } from './hooks.ts';

import { commandScopes } from './chat-commands.ts';
import { writeProtectedWorkspaceFile } from './workspace-files.ts';

export const permissionsFilename = 'permissions.json';

type OperatorItem = `/${Command['name']}` | 'approvals' | 'schedules';
type Item = OperatorItem | '*' | `-${OperatorItem}`;
export type OperatorTarget = { chat: true } | { user: string };
type Grant = OperatorTarget & { id?: string; items: Item[] };
type Scope = ChatRef | undefined;

const delegable = (Object.keys(commandScopes) as Command['name'][]).flatMap(
  (name): OperatorItem[] =>
    commandScopes[name] === 'chat' || commandScopes[name] === 'global'
      ? [`/${name}`]
      : [],
);
const items = new Set<OperatorItem>([...delegable, 'approvals', 'schedules']);

function isItem(value: string): value is OperatorItem {
  return items.has(value as OperatorItem);
}

export function parseOperatorItems(values: readonly unknown[]): Item[] {
  if (!values.length) throw new Error('Missing grant items');
  const wildcard = values.includes('*');
  return [
    ...new Set(
      values.map((value): Item => {
        if (value === '*') return value;
        if (typeof value === 'string') {
          if (isItem(value)) return value;
          if (wildcard && value.startsWith('-') && isItem(value.slice(1)))
            return value as Item;
        }
        throw new Error('Invalid grant item');
      }),
    ),
  ];
}

function allows(grant: Grant, item: OperatorItem) {
  return (
    grant.items.includes(item) ||
    (grant.items.includes('*') && !grant.items.includes(`-${item}`))
  );
}

export function guardedOperatorItems(target: OperatorTarget, values: Item[]) {
  return [...items].filter(
    (item) =>
      allows({ ...target, items: values }, item) &&
      (item === 'approvals' || item === 'schedules'
        ? 'chat' in target
        : commandScopes[item.slice(1) as Command['name']] === 'global'),
  );
}

function validUser(value: unknown): value is string {
  return typeof value === 'string' && /^[^\s:]+:[^\s]+$/u.test(value);
}

function isTelegramServiceUser(
  user: string,
  adapterKind?: Dependencies['adapterKind'],
) {
  if (!user.endsWith(':777000')) return false;
  const raw = user.slice(0, -':777000'.length);
  let adapter = raw;
  try {
    adapter = decodeURIComponent(raw);
  } catch {
    // Raw adapter IDs can contain a percent sign.
  }
  const kind = adapterKind?.(adapter);
  return (
    kind === 'telegram' ||
    (kind === undefined &&
      (adapter === 'telegram' || adapter.startsWith('telegram:')))
  );
}

export function parsePermissions(
  text: string,
  scope: Scope,
  adapterKind?: Dependencies['adapterKind'],
): Grant[] {
  const data: unknown = JSON.parse(text);
  if (
    !data ||
    typeof data !== 'object' ||
    Object.keys(data).length !== 1 ||
    !('grants' in data) ||
    !Array.isArray(data.grants)
  )
    throw new Error('Expected a grants array');
  const ids = new Set<string>();
  return data.grants.map((value: unknown) => {
    if (
      !value ||
      typeof value !== 'object' ||
      Object.keys(value).length !== ('id' in value ? 3 : 2) ||
      !('items' in value) ||
      !Array.isArray(value.items)
    )
      throw new Error('Invalid grant');
    let id: string | undefined;
    if ('id' in value) {
      if (
        typeof value.id !== 'string' ||
        !/^[\da-f-]{36}$/u.test(value.id) ||
        ids.has(value.id)
      )
        throw new Error('Invalid grant ID');
      id = value.id;
      ids.add(id);
    }
    const parsed = parseOperatorItems(value.items);
    const grant = { ...(id && { id }), items: parsed };
    if ('chat' in value && value.chat === true && scope)
      return { chat: true, ...grant };
    if (
      'user' in value &&
      validUser(value.user) &&
      !isTelegramServiceUser(value.user, adapterKind) &&
      (!scope ||
        value.user.startsWith(encodeURIComponent(scope.adapterId) + ':') ||
        value.user.startsWith(scope.adapterId + ':'))
    )
      return { user: value.user, ...grant };
    throw new Error('Invalid grant target');
  });
}

interface Dependencies {
  adapterKind(id: string): string | undefined;
  log: Logger;
  owner(id: string): string | undefined;
  workspace: string;
}

export class Operators {
  readonly #deps: Dependencies;
  readonly #files = new Map<string, { grants: Grant[]; signature: string }>();
  #changes: Promise<unknown> = Promise.resolve();

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  userKey(adapterId: string, userId: string) {
    return `${encodeURIComponent(adapterId)}:${userId}`;
  }

  #targetUser(
    grant: Extract<Grant, { user: string }>,
    chat: ChatRef,
    scoped: boolean,
  ) {
    const { adapterId } = chat;
    const encoded = this.userKey(adapterId, '');
    if (encoded.includes('%') && grant.user.startsWith(encoded))
      return grant.user.slice(encoded.length);
    const prefix = adapterId + ':';
    if (!grant.user.startsWith(prefix)) return;
    if (!scoped) {
      // A raw key with more than one possible adapter must use an escaped ID.
      for (
        let index = grant.user.indexOf(':');
        index !== -1;
        index = grant.user.indexOf(':', index + 1)
      ) {
        const candidate = grant.user.slice(0, index);
        if (candidate !== adapterId && this.#deps.adapterKind(candidate))
          return;
      }
    }
    return grant.user.slice(prefix.length);
  }

  eligible({ adapterId }: ChatRef, userId: string) {
    return (
      userId !== this.#deps.owner(adapterId) &&
      !(userId === '777000' && this.#deps.adapterKind(adapterId) === 'telegram')
    );
  }

  has(chat: ChatRef, userId: string, item: string) {
    return this.grant(chat, userId, item) !== undefined;
  }

  *#matchingGrants(chat: ChatRef, userId: string) {
    if (!this.eligible(chat, userId)) return;
    for (const scope of [chat, undefined]) {
      for (const grant of this.list(scope)) {
        if (
          'chat' in grant ||
          this.#targetUser(grant, chat, Boolean(scope)) === userId
        )
          yield { grant, scope };
      }
    }
  }

  effectiveItems(chat: ChatRef, userId: string) {
    const grants = [...this.#matchingGrants(chat, userId)];
    return [...items].filter((item) =>
      grants.some(({ grant }) => allows(grant, item)),
    );
  }

  grant(chat: ChatRef, userId: string, item: string, requiredId?: string) {
    if (!isItem(item)) return;
    for (const { grant, scope } of this.#matchingGrants(chat, userId)) {
      if (!allows(grant, item)) continue;
      const identity = createHash('sha256')
        .update(
          JSON.stringify([
            scope ? [scope.adapterId, scope.chatId] : null,
            'chat' in grant ? true : this.userKey(chat.adapterId, userId),
            item,
          ]),
        )
        .digest('hex');
      if (requiredId === undefined || requiredId === identity) return identity;
    }
  }

  forChat(chat: ChatRef) {
    return {
      local: this.list(chat),
      global: this.list().filter(
        (grant) =>
          'user' in grant && this.#targetUser(grant, chat, false) !== undefined,
      ),
    };
  }

  #parts(scope: Scope) {
    return scope
      ? [
          'chats',
          pathId(scope.adapterId),
          pathId(scope.chatId),
          chatConfigDirectory,
        ]
      : [];
  }

  list(scope?: ChatRef): readonly Grant[] {
    const parts = this.#parts(scope);
    const path = join(this.#deps.workspace, ...parts, permissionsFilename);
    const previous = this.#files.get(path);
    let signature = '';
    try {
      // Never follow a permission file or a chat directory supplied via symlink.
      let dir = realpathSync(this.#deps.workspace);
      for (const part of parts) {
        dir = join(dir, part);
        if (!lstatSync(dir).isDirectory())
          throw new Error('Invalid permissions directory');
      }
      const fd = openSync(
        join(dir, permissionsFilename),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const stat = fstatSync(fd, { bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n)
          throw new Error('Expected a regular permission file');
        const contents = readFileSync(fd, 'utf8');
        signature = 'file:' + contents;
        if (previous?.signature === signature) return previous.grants;
        const grants = parsePermissions(
          contents,
          scope,
          this.#deps.adapterKind,
        );
        this.#files.set(path, { grants, signature });
        return grants;
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        this.#files.delete(path);
        return [];
      }
      signature ||=
        'error:' + (error instanceof Error ? error.message : 'invalid');
      if (previous?.signature === signature) return previous.grants;
      this.#deps.log({
        ...scope,
        event: 'operator.permissions_invalid',
        level: 'warn',
        scope: scope ? 'chat' : 'global',
      });
      const grants = previous?.grants ?? [];
      this.#files.set(path, { grants, signature });
      return grants;
    }
  }

  change(
    scope: Scope,
    chat: ChatRef,
    directory: string,
    target: OperatorTarget,
    values: Item[] | undefined,
    add: boolean,
    authorized: () => boolean,
  ) {
    const change = this.#changes.then(async () => {
      if (!authorized()) return false;
      const configDir = scope
        ? await ensureChatConfigDirectory(directory)
        : directory;
      const grants = this.list(scope);
      const key = join(
        this.#deps.workspace,
        ...this.#parts(scope),
        permissionsFilename,
      );
      const revision = this.#files.get(key);
      const matches = (grant: Grant) =>
        'chat' in target
          ? 'chat' in grant
          : 'user' in grant &&
            (grant.user === target.user ||
              this.#targetUser(grant, chat, Boolean(scope)) ===
                target.user.slice(this.userKey(chat.adapterId, '').length));
      const added = values && { ...target, items: values };
      const next =
        add && added
          ? [...grants, added]
          : grants.flatMap((grant) => {
              if (!matches(grant)) return [grant];
              if (!values) return [];
              const kept = grant.items.filter((item) => !values.includes(item));
              if (kept.includes('*')) {
                for (const value of values) {
                  if (isItem(value) && !kept.includes(`-${value}`))
                    kept.push(`-${value}`);
                }
              } else {
                return kept.some(isItem)
                  ? [{ ...grant, items: kept.filter(isItem) }]
                  : [];
              }
              return [{ ...grant, items: kept }];
            });
      writeProtectedWorkspaceFile(
        join(configDir, permissionsFilename),
        JSON.stringify({ grants: next }, null, 2) + '\n',
        () => {
          if (!authorized()) return false;
          this.list(scope);
          return this.#files.get(key) === revision;
        },
      );
      return true;
    });
    this.#changes = change.catch(() => undefined);
    return change;
  }
}
