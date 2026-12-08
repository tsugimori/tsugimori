import type { ChatRef, PrincipalRef } from '@tsugimori/plugin-sdk';

import {
  chatConfigDirectory,
  ensureChatConfigDirectory,
  pathId,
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

import type { Command, SystemItem } from './chat-commands.ts';
import type { Logger } from './hooks.ts';

import { commandScopes } from './chat-commands.ts';
import { writeProtectedWorkspaceFile } from './workspace-files.ts';

export const permissionsFilename = 'permissions.json';

type OperatorItem =
  | `/${Command['name']}`
  | 'approvals'
  | 'forgot'
  | 'memory'
  | 'rules'
  | 'sandbox'
  | 'schedules';
type AnyItem = OperatorItem | SystemItem;
type Item = AnyItem | '*' | `-${AnyItem}`;
export type OperatorTarget = { chat: true } | { user: string };
type Grant = OperatorTarget & { id?: string; items: Item[]; system?: true };
type ListedGrant = { items: Item[]; userId?: string };
type Scope = ChatRef | undefined;

const delegable = (Object.keys(commandScopes) as Command['name'][]).flatMap(
  (name): OperatorItem[] =>
    commandScopes[name] === 'chat' || commandScopes[name] === 'global'
      ? [`/${name}`]
      : [],
);
const items = new Set<OperatorItem>([
  ...delegable,
  'approvals',
  'forgot',
  'memory',
  'rules',
  'sandbox',
  'schedules',
]);

// System items are adapter-wide and never overlap chat items or their wildcard.
const systemItems = new Set<SystemItem>([
  'update',
  'update.auto',
  'allowlist',
  'sticker',
  'ingress',
  'workspace',
  'browser',
  'setup',
]);

function isItem(value: string): value is OperatorItem {
  return items.has(value as OperatorItem);
}

function isSystemItem(value: string): value is SystemItem {
  return systemItems.has(value as SystemItem);
}

const validItem = (system: boolean) => (system ? isSystemItem : isItem);

export function isOperatorItem(value: string, system = false) {
  return value === '*' || validItem(system)(value);
}

export function parseOperatorItems(
  values: readonly unknown[],
  system = false,
): Item[] {
  if (!values.length) throw new Error('Missing grant items');
  const valid = validItem(system);
  const wildcard = values.includes('*');
  return [
    ...new Set(
      values.map((value): Item => {
        if (value === '*') return value;
        if (typeof value === 'string') {
          if (valid(value)) return value;
          if (wildcard && value.startsWith('-') && valid(value.slice(1)))
            return value as Item;
        }
        throw new Error('Invalid grant item');
      }),
    ),
  ];
}

function allows(values: readonly Item[], item: AnyItem) {
  return (
    values.includes(item) ||
    (values.includes('*') && !values.includes(`-${item}`))
  );
}

export function operatorGrantItems(
  target: OperatorTarget,
  values: readonly Item[] = [],
  system = false,
) {
  if (system) {
    // Every system item reaches adapter-wide or gateway-wide functions.
    const expanded = [...systemItems].filter((item) => allows(values, item));
    return { expanded, guarded: expanded };
  }
  const expanded = [...items].filter((item) => allows(values, item));
  const guarded = expanded.filter((item) =>
    item === 'approvals' ||
    item === 'forgot' ||
    item === 'memory' ||
    item === 'rules' ||
    item === 'sandbox' ||
    item === 'schedules'
      ? 'chat' in target
      : commandScopes[item.slice(1) as Command['name']] === 'global',
  );
  return { expanded, guarded };
}

export function userKey(adapterId: string, userId: string) {
  return `${pathId(adapterId)}:${userId}`;
}

/**
 * The identity of the grant that lets a holder use an item in a scope. Records
 * that depend on a grant, such as operator schedules, store it and lose their
 * authority when it no longer matches.
 */
export function grantIdentity(
  scope: readonly [adapterId: string, chatId: string] | 'system' | null,
  holder: string | true,
  item: string,
) {
  return createHash('sha256')
    .update(JSON.stringify([scope, holder, item]))
    .digest('hex');
}

function parseUserKey(value: unknown) {
  if (typeof value !== 'string') return;
  const match = /^([^\s:]+):([^\s]+)$/u.exec(value);
  if (!match) return;
  try {
    const adapterId = decodeURIComponent(match[1]!);
    const userId = match[2]!;
    if (userKey(adapterId, userId) === value) return { adapterId, userId };
  } catch {
    return;
  }
}

function readPermissions(path: string) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1)
      throw new Error('Expected a regular permission file');
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

export function parsePermissions(
  text: string,
  scope: Scope,
  platformUsers?: Dependencies['platformUsers'],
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
      Object.keys(value).length !==
        2 + Number('id' in value) + Number('system' in value) ||
      !('items' in value) ||
      !Array.isArray(value.items)
    )
      throw new Error('Invalid grant');
    let system = false;
    if ('system' in value) {
      // System grants live only in the workspace file and name one user.
      if (value.system !== true || scope || !('user' in value))
        throw new Error('Invalid system grant');
      system = true;
    }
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
    const parsed = parseOperatorItems(value.items, system);
    const grant = {
      ...(id && { id }),
      items: parsed,
      ...(system && { system: true as const }),
    };
    if ('chat' in value && value.chat === true && scope)
      return { chat: true, ...grant };
    if ('user' in value && typeof value.user === 'string') {
      const user = parseUserKey(value.user);
      if (user && (!scope || user.adapterId === scope.adapterId)) {
        const { adapterId, userId } = user;
        // A grant for a platform that is not configured stays inert: matching
        // re-checks eligibility and fails closed until the platform resolves.
        if (!platformUsers?.(adapterId)?.serviceUserIds?.includes(userId))
          return { user: value.user, ...grant };
      }
    }
    throw new Error('Invalid grant target');
  });
}

/** User ID rules declared by the platform of one adapter instance. */
export interface PlatformUsers {
  serviceUserIds?: readonly string[];
  userIdPattern?: RegExp;
}

interface Dependencies {
  isOwner(principal: PrincipalRef): boolean;
  log: Logger;
  /**
   * Maps a user and chat that stand in for another one, such as a ticket work
   * chat user, to the platform user and chat whose grants apply.
   */
  origin?(
    chat: ChatRef,
    userId: string,
  ): { chat: ChatRef; userId: string } | undefined;
  /** Undefined when the adapter's platform cannot be resolved. */
  platformUsers(adapterId: string): PlatformUsers | undefined;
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
    return userKey(adapterId, userId);
  }

  /** User ID rules for the adapter's platform, or undefined when it cannot be resolved. */
  platformUsers(adapterId: string) {
    return this.#deps.platformUsers(adapterId);
  }

  #resolve(chat: ChatRef, userId: string) {
    return this.#deps.origin?.(chat, userId) ?? { chat, userId };
  }

  eligible(chat: ChatRef, userId: string) {
    ({ chat, userId } = this.#resolve(chat, userId));
    const { adapterId } = chat;
    const users = this.#deps.platformUsers(adapterId);
    return (
      users !== undefined &&
      !this.#deps.isOwner({ adapterId, userId }) &&
      !users.serviceUserIds?.includes(userId)
    );
  }

  has(chat: ChatRef, userId: string, item: string) {
    return this.grant(chat, userId, item) !== undefined;
  }

  /** Checks an adapter-wide system item; chat items never match here. */
  hasSystem(adapterId: string, userId: string, item: string) {
    return (
      isSystemItem(item) && this.has({ adapterId, chatId: '' }, userId, item)
    );
  }

  *#matchingGrants(chat: ChatRef, userId: string, system = false) {
    if (!this.eligible(chat, userId)) return;
    for (const scope of system ? [undefined] : [chat, undefined]) {
      for (const grant of this.list(scope)) {
        if (
          Boolean(grant.system) === system &&
          ('chat' in grant || grant.user === userKey(chat.adapterId, userId))
        )
          yield { grant, scope };
      }
    }
  }

  effectiveItems(chat: ChatRef, userId: string) {
    ({ chat, userId } = this.#resolve(chat, userId));
    const grants = [...this.#matchingGrants(chat, userId)];
    return [...items].filter((item) =>
      grants.some(({ grant }) => allows(grant.items, item)),
    );
  }

  /** Returns the grant identity when the user holds a chat or system item. */
  grant(chat: ChatRef, userId: string, item: string, requiredId?: string) {
    ({ chat, userId } = this.#resolve(chat, userId));
    const system = isSystemItem(item);
    if (!system && !isItem(item)) return;
    for (const { grant, scope } of this.#matchingGrants(chat, userId, system)) {
      if (!allows(grant.items, item)) continue;
      const identity = grantIdentity(
        scope ? [scope.adapterId, scope.chatId] : system ? 'system' : null,
        'chat' in grant ? true : this.userKey(chat.adapterId, userId),
        item,
      );
      if (requiredId === undefined || requiredId === identity) return identity;
    }
  }

  forChat(chat: ChatRef) {
    const list = (scope: Scope, system = false) =>
      this.list(scope).flatMap((grant): ListedGrant[] => {
        if (Boolean(grant.system) !== system) return [];
        if ('chat' in grant) return [{ items: grant.items }];
        const user = parseUserKey(grant.user);
        return user?.adapterId === chat.adapterId
          ? [{ items: grant.items, userId: user.userId }]
          : [];
      });
    return {
      local: list(chat),
      global: list(undefined),
      system: list(undefined, true),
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
      const contents = readPermissions(join(dir, permissionsFilename));
      signature = 'file:' + contents;
      if (previous?.signature === signature) return previous.grants;
      const grants = parsePermissions(
        contents,
        scope,
        this.#deps.platformUsers,
      );
      this.#files.set(path, { grants, signature });
      return grants;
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
    directory: string,
    target: OperatorTarget,
    values: Item[] | undefined,
    add: boolean,
    authorized: () => boolean,
    beforeChange?: () => void,
    system = false,
  ) {
    const valid = validItem(system);
    const change = this.#changes.then(async () => {
      if (!authorized()) return;
      const grants = this.list(scope);
      const key = join(
        this.#deps.workspace,
        ...this.#parts(scope),
        permissionsFilename,
      );
      const revision = this.#files.get(key);
      const matches = (grant: Grant) => {
        const sameTarget =
          'chat' in target
            ? 'chat' in grant
            : 'user' in grant && grant.user === target.user;
        return (
          sameTarget &&
          Boolean(grant.system) === system &&
          (!values ||
            values.some((value) =>
              value === '*'
                ? grant.items.includes('*')
                : valid(value) && allows(grant.items, value),
            ))
        );
      };
      if (!add && !grants.some(matches)) return 'missing';
      const added = values && {
        ...target,
        ...(system && { system: true as const }),
        items: values,
      };
      const next =
        add && added
          ? [...grants, added]
          : grants.flatMap((grant) => {
              if (!matches(grant)) return [grant];
              if (!values) return [];
              const kept = grant.items.filter((item) => !values.includes(item));
              if (kept.includes('*')) {
                for (const value of values) {
                  if (valid(value) && !kept.includes(`-${value}`))
                    kept.push(`-${value}`);
                }
              } else {
                return kept.some(valid)
                  ? [{ ...grant, items: kept.filter(valid) }]
                  : [];
              }
              return [{ ...grant, items: kept }];
            });
      const configDir = scope
        ? await ensureChatConfigDirectory(directory)
        : directory;
      writeProtectedWorkspaceFile(
        join(configDir, permissionsFilename),
        JSON.stringify({ grants: next }, null, 2) + '\n',
        () => {
          if (!authorized()) return false;
          this.list(scope);
          if (this.#files.get(key) !== revision) return false;
          beforeChange?.();
          return true;
        },
      );
      return 'changed';
    });
    this.#changes = change.catch(() => undefined);
    return change;
  }
}
