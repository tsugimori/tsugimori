import type {
  ChatRef,
  ContextBlock,
  ToolDefinition,
} from '@tsugimori/plugin-sdk';
import type { Store } from '@tsugimori/storage';

import { pathId } from '@tsugimori/context';
import { chatMemoryDirectory, ToolFailure } from '@tsugimori/plugin-sdk';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  unlink,
} from 'node:fs/promises';
import { join } from 'node:path';

import type { Logger } from './hooks.ts';

import {
  recordWorkspace,
  withWorkspaceChanges,
  writeWorkspaceFile,
} from './workspace-files.ts';

type Source = {
  messageId: string;
  seq: number;
  time: number;
  userId: string;
};

type Turn = {
  canManage(): boolean;
  chat: ChatRef;
  isAbout(userId: string): boolean;
  isOwner(): boolean;
  source: Source;
};

type Background = {
  chat: ChatRef;
  current(seq: number): boolean;
  sources: ReadonlyMap<number, Source>;
};

type TargetArgs = {
  adapterId?: string;
  chatId?: string;
  scope?: 'chat' | 'person';
  userId?: string;
};

type Mutation = TargetArgs & {
  all?: boolean;
  drop?: string[];
  match?: string;
  sourceSeq?: number;
  text?: string;
};

const personBytes = 1024;
const chatBytes = 2048;
const sourceTag = / \(\d{4}-\d{2}-\d{2}, msg [^)]+\)$/u;

const string = { type: 'string', minLength: 1, maxLength: 2048 };
const targetFields = {
  scope: { enum: ['chat', 'person'] },
  userId: string,
  chatId: string,
  adapterId: string,
};

function schema(properties: Record<string, unknown>, required: string[] = []) {
  return { type: 'object', additionalProperties: false, properties, required };
}

function missing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function untag(line: string) {
  return line.replace(sourceTag, '');
}

function personFile(userId: string) {
  const encoded = pathId(userId);
  const stem =
    Buffer.byteLength(encoded) > 200
      ? `@sha256-${createHash('sha256').update(userId).digest('hex')}`
      : encoded;
  return `people/${stem}.md`;
}

async function directory(
  root: string,
  parts: readonly string[],
  create = false,
) {
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    if (create)
      await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
        if (!(
          error instanceof Error &&
          'code' in error &&
          error.code === 'EEXIST'
        ))
          throw error;
      });
    const info = await lstat(path).catch((error: unknown) => {
      if (!missing(error)) throw error;
    });
    if (!info) return;
    if (!info.isDirectory())
      throw new ToolFailure('Invalid chat memory directory');
  }
  return path;
}

async function read(
  path: string,
  malformed: (line: number) => void,
  mode?: 'delete' | 'forget',
) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: unknown) => {
    if (!missing(error)) throw error;
  });
  if (!file) return;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || (!mode && info.size > 64 * 1024))
      throw new ToolFailure('Invalid chat memory file');
    if (mode === 'forget') return [];
    const content = await file.readFile('utf8');
    return content.split(/\r?\n/u).flatMap((line, index) => {
      if (!line) return [];
      if (line.startsWith('- ') && sourceTag.test(line)) return [line.slice(2)];
      malformed(index + 1);
      return [];
    });
  } finally {
    await file.close();
  }
}

function find(entries: readonly string[], match: string) {
  const matches = entries.flatMap((entry, index) =>
    entry === match || untag(entry) === match ? [index] : [],
  );
  if (matches.length !== 1)
    throw new ToolFailure(
      matches.length
        ? 'More than one memory bullet matches'
        : 'No memory bullet matches',
    );
  return matches[0]!;
}

interface Dependencies {
  invalidate(chat: ChatRef): void;
  log: Logger;
  store: Store;
  workspace: string;
}

export class Memory {
  readonly #deps: Dependencies;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  async #chatDirectory(chat: ChatRef, create = false) {
    return directory(
      await realpath(this.#deps.workspace),
      ['chats', pathId(chat.adapterId), pathId(chat.chatId)],
      create,
    );
  }

  async #entries(workdir: string, userId?: string, mode?: 'delete' | 'forget') {
    const relative = userId === undefined ? 'chat.md' : personFile(userId);
    const path = await directory(workdir, [
      chatMemoryDirectory,
      ...(userId === undefined ? [] : ['people']),
    ]);
    if (path)
      return read(
        join(workdir, chatMemoryDirectory, relative),
        (line) =>
          this.#deps.log({
            level: 'warn',
            event: 'memory.malformed_bullet',
            target: relative,
            reason: `Line ${line}`,
          }),
        mode,
      );
  }

  async context(
    chat: ChatRef,
    people: readonly string[],
  ): Promise<ContextBlock[]> {
    const workdir = await this.#chatDirectory(chat).catch(() => undefined);
    if (!workdir) return [];
    const subjects = [undefined, ...new Set(people)];
    const entries = await Promise.all(
      subjects.map(async (userId) => {
        const bullets =
          (await this.#entries(workdir, userId).catch(() => undefined)) ?? [];
        const content = bullets.map((line) => `- ${line}\n`).join('');
        if (
          Buffer.byteLength(content) >
          (userId === undefined ? chatBytes : personBytes)
        )
          return;
        return content
          ? {
              ...(userId === undefined
                ? { scope: 'chat' }
                : { scope: 'person', userId }),
              content,
            }
          : undefined;
      }),
    );
    return entries.flatMap((entry) =>
      entry
        ? [
            {
              scope: 'inline',
              source: 'external',
              trust: 'untrusted',
              content: `Chat memory ${JSON.stringify(entry)}`,
            },
          ]
        : [],
    );
  }

  tools(turn?: Turn | Background): ToolDefinition[] {
    const background = turn && 'sources' in turn ? turn : undefined;
    const properties = background
      ? {
          scope: targetFields.scope,
          userId: string,
          sourceSeq: { type: 'integer', minimum: 1 },
        }
      : targetFields;
    const required = background ? ['scope', 'sourceSeq'] : ['scope'];
    const drop = {
      type: 'array',
      items: string,
      uniqueItems: true,
      maxItems: 100,
    };
    return [
      {
        name: 'memory.save',
        description:
          'Save a durable fact stated in this chat. Person scope defaults to the sender and may target the person clearly discussed in the source message. Use memory.edit for an existing bullet. Use drop to remove obsolete bullets in the same file atomically. Limits are 2048 bytes for chat and 1024 bytes per person.' +
          (background
            ? ' Supply sourceSeq for the message stating the fact. A person entry must be sourced from the person themselves.'
            : ' Only the owner may specify another chat.'),
        schema: schema({ ...properties, text: string, drop }, [
          ...required,
          'text',
        ]),
        run: (args, task) =>
          this.#mutate(turn, 'save', args as Mutation, task.signal),
      },
      {
        name: 'memory.edit',
        description:
          'Replace a matching bullet to consolidate or correct a fact. Match the complete bullet text with or without its source tag, excluding the bullet marker. Use drop for additional obsolete bullets in the same file. Editing another person’s entries requires the memory grant or owner authority in an addressed turn.',
        schema: schema({ ...properties, match: string, text: string, drop }, [
          ...required,
          'match',
          'text',
        ]),
        run: (args, task) =>
          this.#mutate(turn, 'edit', args as Mutation, task.signal),
      },
      {
        name: 'memory.delete',
        description:
          'Forget one or more matching bullets (match or drop), or delete a whole person file with all: true. Match the complete bullet text with or without its source tag, excluding the bullet marker. Deleting another person’s entries requires the memory grant or owner authority in an addressed turn.',
        schema: schema(
          { ...properties, match: string, drop, all: { type: 'boolean' } },
          required,
        ),
        run: (args, task) =>
          this.#mutate(turn, 'delete', args as Mutation, task.signal),
      },
      {
        name: 'memory.view',
        description:
          'View stored memory. Person scope defaults to the sender. Use scope chat for the shared notes and list: true for a file listing. Listing files or reading another person’s entries requires the memory grant or owner. The owner may specify another chat.',
        schema: schema({
          ...(background
            ? { scope: targetFields.scope, userId: string }
            : properties),
          list: { type: 'boolean' },
        }),
        run: (args, task) =>
          this.#view(
            turn,
            args as TargetArgs & { list?: boolean },
            task.signal,
          ),
      },
    ];
  }

  #target(turn: Turn | Background | undefined, args: TargetArgs) {
    if (!turn)
      throw new ToolFailure(
        "Memory requires a person's own message in an addressed turn. Bot, forwarded and scheduled messages cannot change memory.",
      );
    const owner = 'isOwner' in turn && turn.isOwner();
    const chat = {
      adapterId: args.adapterId ?? turn.chat.adapterId,
      chatId: args.chatId ?? turn.chat.chatId,
    };
    const { store } = this.#deps;
    const target = store.resolveChat(chat);
    const crossChat =
      target.adapterId !== turn.chat.adapterId ||
      target.chatId !== turn.chat.chatId;
    if (
      (args.adapterId !== undefined && args.chatId === undefined) ||
      (crossChat && !owner)
    )
      throw new ToolFailure('Only the owner can access another chat’s memory');
    const record = store.getChat(target);
    if (!record) throw new ToolFailure('Chat not found');
    return { record, crossChat, owner };
  }

  async #view(
    turn: Turn | Background | undefined,
    args: TargetArgs & { list?: boolean },
    signal: AbortSignal,
  ) {
    const { record, crossChat } = this.#target(turn, args);
    const addressed = turn && 'source' in turn ? turn : undefined;
    const userId =
      args.scope === 'chat'
        ? undefined
        : (args.userId ?? (crossChat ? undefined : addressed?.source.userId));
    const validate = () => {
      signal.throwIfAborted();
      const { owner } = this.#target(turn, args);
      if (
        addressed &&
        !owner &&
        !addressed.canManage() &&
        (args.list ||
          (userId !== undefined && userId !== addressed.source.userId))
      )
        throw new ToolFailure(
          'The memory grant is required to view those entries',
        );
      if (!args.list && args.scope !== 'chat' && !userId)
        throw new ToolFailure(
          'Specify a person’s native user ID or scope chat',
        );
    };
    validate();
    const workdir = await this.#chatDirectory(record);
    if (!args.list) {
      const entries = workdir
        ? await this.#entries(workdir, userId)
        : undefined;
      validate();
      return { entries: entries ?? [] };
    }
    const dir =
      workdir && (await directory(workdir, [chatMemoryDirectory, 'people']));
    const people = dir
      ? (await readdir(dir, { withFileTypes: true }))
          .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
          .map(({ name }) => `people/${name}`)
          .sort()
      : [];
    const hasChat = workdir && (await this.#entries(workdir))?.length;
    validate();
    return { files: hasChat ? ['chat.md', ...people] : people };
  }

  async #mutate(
    turn: Turn | Background | undefined,
    operation: 'save' | 'edit' | 'delete',
    args: Mutation,
    signal: AbortSignal,
  ) {
    const { record, crossChat } = this.#target(turn, args);
    const background = turn && 'sources' in turn ? turn : undefined;
    const source = background
      ? background.sources.get(args.sourceSeq ?? 0)
      : turn && 'source' in turn
        ? turn.source
        : undefined;
    if (!source)
      throw new ToolFailure('Select a message from this memory pass');
    const userId =
      args.scope === 'person' ? (args.userId ?? source.userId) : undefined;
    if (args.scope === 'chat' && args.userId !== undefined)
      throw new ToolFailure('Specify scope person for a user ID');
    if (crossChat && args.scope === 'person' && args.userId === undefined)
      throw new ToolFailure('Specify the native user ID in the target chat');
    const forgetKey = userId === undefined ? 'chat' : `person:${userId}`;
    const validate = () => {
      signal.throwIfAborted();
      const { record, owner } = this.#target(turn, args);
      if (background) {
        if (
          !background.current(source.seq) ||
          source.seq <= (record.memoryForgetThrough?.[forgetKey] ?? 0)
        )
          throw new ToolFailure(
            'The source is no longer available for consolidation',
          );
        if (userId !== undefined && userId !== source.userId)
          throw new ToolFailure('A person entry must come from that person');
      } else if (
        userId !== undefined &&
        userId !== source.userId &&
        turn &&
        'source' in turn
      ) {
        if (
          (operation !== 'save' || args.drop?.length) &&
          !owner &&
          !turn.canManage()
        )
          throw new ToolFailure(
            'The memory grant is required to change those entries',
          );
        if (operation === 'save' && !owner && !turn.isAbout(userId))
          throw new ToolFailure(
            'A person entry needs a source message clearly about that person',
          );
      }
      if (
        args.all &&
        (operation !== 'delete' ||
          userId === undefined ||
          args.match ||
          args.drop?.length)
      )
        throw new ToolFailure('Use all only to delete a whole person file');
      if (
        operation === 'delete' &&
        !args.all &&
        !args.match &&
        !args.drop?.length
      )
        throw new ToolFailure('Specify memory bullets to forget');
    };
    validate();
    const workdir = await this.#chatDirectory(record, true);
    if (!workdir) throw new ToolFailure('Chat memory directory is unavailable');
    return withWorkspaceChanges(workdir, async () => {
      validate();
      const relative = join(
        chatMemoryDirectory,
        userId === undefined ? 'chat.md' : personFile(userId),
      );
      const file = await this.#entries(
        workdir,
        userId,
        operation === 'delete' ? (args.all ? 'forget' : 'delete') : undefined,
      );
      const previous = file ?? [];
      const next = [...previous];
      const matches = args.drop ?? [];
      const removed =
        operation === 'delete'
          ? new Set(
              previous.flatMap((entry, index) =>
                [...matches, args.match].some(
                  (match) => entry === match || untag(entry) === match,
                )
                  ? [index]
                  : [],
              ),
            )
          : new Set(matches.map((match) => find(previous, match)));
      if (operation === 'edit') {
        const index = find(previous, args.match!);
        if (removed.has(index))
          throw new ToolFailure('Use each match only once');
        next[index] = this.#bullet(args.text, source);
      } else if (operation === 'save') {
        const bullet = this.#bullet(args.text, source);
        if (
          !previous.some(
            (line, index) =>
              !removed.has(index) && untag(line) === untag(bullet),
          )
        )
          next.push(bullet);
      }
      const entries = next.filter((_, index) => !removed.has(index));
      const data = entries.map((entry) => `- ${entry}\n`).join('');
      if (
        operation !== 'delete' &&
        Buffer.byteLength(data) >
          (userId === undefined ? chatBytes : personBytes)
      )
        throw new ToolFailure(
          'Memory file is full. Merge or drop less useful bullets and retry.',
        );
      const changed = args.all
        ? file !== undefined
        : entries.length !== previous.length ||
          entries.some((entry, index) => entry !== previous[index]);
      const path = join(workdir, relative);
      if (data && changed)
        await directory(
          workdir,
          [chatMemoryDirectory, ...(userId === undefined ? [] : ['people'])],
          true,
        );
      validate();
      if (data && changed)
        await writeWorkspaceFile(path, data, 0o600, validate);
      else if (changed)
        await unlink(path).catch((error: unknown) => {
          if (!missing(error)) throw error;
        });
      if (operation === 'delete')
        this.#deps.store.setMemoryForget(record, forgetKey, source.seq);
      if (
        operation === 'delete' ||
        (changed && (operation === 'edit' || removed.size))
      )
        this.#deps.invalidate(record);
      if (changed)
        await recordWorkspace(workdir, source.userId, relative, {
          chat: { adapterId: record.adapterId, chatId: record.chatId },
          source: turn!.chat,
          messageId: source.messageId,
        });
      return { path: relative, changed };
    });
  }

  #bullet(text: string | undefined, { messageId, time }: Source) {
    text = text?.trim();
    if (
      !text ||
      !text.isWellFormed() ||
      /[\p{Cc}\p{Zl}\p{Zp}]/u.test(text) ||
      sourceTag.test(text)
    )
      throw new ToolFailure(
        'Use a single line of memory text without a source tag',
      );
    const id = /[\s()%]/u.test(messageId)
      ? encodeURIComponent(messageId)
          .replaceAll('(', '%28')
          .replaceAll(')', '%29')
      : messageId;
    return `${text} (${new Date(time).toISOString().slice(0, 10)}, msg ${id})`;
  }
}
