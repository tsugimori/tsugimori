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
  readdirSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import type { Command, SystemItem } from './chat-commands.ts';
import type { Logger } from './hooks.ts';

import { commandScopes } from './chat-commands.ts';
import { writeProtectedWorkspaceFile } from './workspace-files.ts';

export const permissionsFilename = 'permissions.json';

type OperatorItem =
  | `/${Command['name']}`
  | 'approvals'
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
    item === 'memory' ||
    item === 'rules' ||
    item === 'sandbox' ||
    item === 'schedules'
      ? 'chat' in target
      : commandScopes[item.slice(1) as Command['name']] === 'global',
  );
  return { expanded, guarded };
}

function userKey(adapterId: string, userId: string) {
  return `${encodeURIComponent(adapterId)}:${userId}`;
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
        const kind = adapterKind?.(adapterId);
        const telegram =
          kind === 'telegram' ||
          (kind === undefined &&
            (adapterId === 'telegram' || adapterId.startsWith('telegram:')));
        if (userId !== '777000' || !telegram)
          return { user: value.user, ...grant };
      }
    }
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
    return userKey(adapterId, userId);
  }

  migratePermissions(platforms: readonly { id: string; kind: string }[]) {
    const workspace = realpathSync(this.#deps.workspace);
    const adapters = new Map(platforms.map(({ id, kind }) => [id, kind]));
    let count = 0;
    const migrate = (path: string, scope?: ChatRef) => {
      try {
        const currentDirectory = () =>
          realpathSync(dirname(path)) === dirname(path);
        if (!currentDirectory()) return;
        const oldText = readPermissions(path);
        const data = JSON.parse(oldText) as { grants?: { user?: unknown }[] };
        if (!Array.isArray(data?.grants)) return;
        let changed = false;
        for (const grant of data.grants) {
          if (typeof grant?.user !== 'string') continue;
          const raw = grant.user;
          const candidates = (
            scope ? [scope.adapterId] : [...adapters.keys()]
          ).filter((id) => raw.startsWith(id + ':'));
          const current = parseUserKey(raw);
          if (
            candidates.length !== 1 ||
            (current &&
              current.adapterId !== candidates[0] &&
              adapters.has(current.adapterId))
          )
            continue;
          const adapterId = candidates[0]!;
          const encoded = userKey(adapterId, raw.slice(adapterId.length + 1));
          if (encoded === raw) continue;
          grant.user = encoded;
          changed = true;
        }
        if (!changed) return;
        const newText = JSON.stringify(data, null, 2) + '\n';
        parsePermissions(newText, scope, (id) => adapters.get(id));
        writeProtectedWorkspaceFile(
          path,
          newText,
          () => currentDirectory() && readPermissions(path) === oldText,
        );
        count++;
      } catch (error) {
        if (!(
          error instanceof Error &&
          'code' in error &&
          error.code === 'ENOENT'
        ))
          this.#deps.log({
            event: 'operator.permissions_migration_failed',
            level: 'warn',
          });
      }
    };
    migrate(join(workspace, permissionsFilename));
    const chats = join(workspace, 'chats');
    if (lstatSync(chats, { throwIfNoEntry: false })?.isDirectory()) {
      for (const adapter of adapters.keys()) {
        const dir = join(chats, pathId(adapter));
        if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const config = join(dir, entry.name, chatConfigDirectory);
          if (lstatSync(config, { throwIfNoEntry: false })?.isDirectory())
            migrate(join(config, permissionsFilename), {
              adapterId: adapter,
              chatId: entry.name,
            });
        }
      }
    }
    if (count)
      this.#deps.log({ event: 'operator.permissions_migrated', level: 'info' });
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
    const grants = [...this.#matchingGrants(chat, userId)];
    return [...items].filter((item) =>
      grants.some(({ grant }) => allows(grant.items, item)),
    );
  }

  /** Returns the grant identity when the user holds a chat or system item. */
  grant(chat: ChatRef, userId: string, item: string, requiredId?: string) {
    const system = isSystemItem(item);
    if (!system && !isItem(item)) return;
    for (const { grant, scope } of this.#matchingGrants(chat, userId, system)) {
      if (!allows(grant.items, item)) continue;
      const identity = createHash('sha256')
        .update(
          JSON.stringify([
            scope ? [scope.adapterId, scope.chatId] : system ? 'system' : null,
            'chat' in grant ? true : this.userKey(chat.adapterId, userId),
            item,
          ]),
        )
        .digest('hex');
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
      const grants = parsePermissions(contents, scope, this.#deps.adapterKind);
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
