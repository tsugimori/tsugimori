import type {
  ChatRef,
  ContextBlock,
  PrincipalRef,
  ToolContext,
  ToolDefinition,
} from '@tsugimori/plugin-sdk';
import type { Store } from '@tsugimori/storage';

import {
  pathId,
  withWorkspaceChanges,
  writeWorkspaceFile,
} from '@tsugimori/plugin-sdk';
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
import type { ParallelWrites } from './parallel-writes.ts';

import { describeError } from './errors.ts';
import { recordWorkspace } from './workspace-files.ts';

type Source = {
  chat: ChatRef;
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
  /** A /review turn reads chat-level notes and the sender's own entries only. */
  review?: boolean;
  /**
   * The turn is limited to one source chat of a work chat that also holds other
   * chats' messages, so the work chat's shared notes may repeat them.
   */
  scoped?: boolean;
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
  scope?: 'chat' | 'global' | 'person';
  userId?: string;
};

type Mutation = TargetArgs & {
  all?: boolean;
  drop?: string[];
  dropChat?: string[];
  match?: string;
  sourceSeq?: number;
  text?: string;
};

const personBytes = 1024;
const chatBytes = 2048;
const globalBytes = 2048;
const globalFile = 'global.md';
const sourceTag = / \(\d{4}-\d{2}-\d{2}, msg [^)]+\)$/u;
const globalSourceTag =
  / \(\d{4}-\d{2}-\d{2}, msg [^\s)]+, chat [^/\s)]+\/[^/\s)]+\)$/u;

const string = { type: 'string', minLength: 1, maxLength: 2048 };
const targetFields = {
  scope: { enum: ['chat', 'global', 'person'] },
  userId: string,
  chatId: string,
  adapterId: string,
};
/**
 * The global scope rules. A chat turn reads them in the framework guidance;
 * the background memory agent, which has none, reads them here.
 */
const globalGuidance =
  'Global scope is for identity, character details such as a birthday, and standing global defaults about the agent itself. Save only the owner’s own statements or corrections. Forwarded or quoted text within an owner message does not count. Never save chat-specific content, information about other people, or private chat material unrelated to the agent itself globally.';
const globalWrite =
  'Global writes require the selected source message itself to be from the verified owner.';

function schema(properties: Record<string, unknown>, required: string[] = []) {
  return { type: 'object', additionalProperties: false, properties, required };
}

function missing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function untag(line: string) {
  return line.replace(sourceTag, '');
}

function bullets(entries: readonly string[]) {
  return entries.map((line) => `- ${line}\n`).join('');
}

function encodeSourceId(id: string) {
  return id.replaceAll('(', '%28').replaceAll(')', '%29');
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
    if (!info.isDirectory()) throw new ToolFailure('Invalid memory directory');
  }
  return path;
}

async function read(
  path: string,
  malformed: (line: number) => void,
  tag: RegExp,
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
      throw new ToolFailure('Invalid memory file');
    if (mode === 'forget') return [];
    const content = await file.readFile('utf8');
    return content.split(/\r?\n/u).flatMap((line, index) => {
      if (!line) return [];
      if (line.startsWith('- ') && tag.test(line)) return [line.slice(2)];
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
  isOwner(principal: PrincipalRef): boolean;
  log: Logger;
  /** Detects chat memory that another running task changed before a write. */
  parallelWrites?: Pick<ParallelWrites, 'check' | 'saw'>;
  /** Removes configured secrets from logged errors. */
  redact(text: string): string;
  store: Store;
  workspace: string;
}

const chatMemoryPrefix = 'Chat memory ';

const globalNotesPrefix = 'Global notes ';

/** Tells the agent how memory blocks of a continued session relate. */
export const memoryGuidance =
  'Global notes and Chat memory blocks each hold the complete notes of one scope: global, the chat, or one person. A continued conversation sends a scope again only after it changes, and the latest block of a scope replaces every earlier one.';

/** The person whose entries a recorded memory context block holds, if any. */
export function memoryPerson(content: string) {
  const scope = memoryScope(content);
  return scope?.startsWith('person:')
    ? scope.slice('person:'.length)
    : undefined;
}

/**
 * The scope a memory context block holds: `global`, `chat`, or
 * `person:<native user ID>`. Undefined for any other block.
 */
export function memoryScope(content: string) {
  if (content.startsWith(globalNotesPrefix)) return 'global';
  if (!content.startsWith(chatMemoryPrefix)) return;
  try {
    const entry = JSON.parse(content.slice(chatMemoryPrefix.length)) as {
      scope?: unknown;
      userId?: unknown;
    };
    if (entry.scope === 'chat') return 'chat';
    return entry.scope === 'person' && typeof entry.userId === 'string'
      ? `person:${entry.userId}`
      : undefined;
  } catch {
    return;
  }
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

  async #entries(
    workdir: string,
    relative = 'chat.md',
    mode?: 'delete' | 'forget',
  ) {
    const path = await this.#notesDirectory(workdir, relative);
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
        relative === globalFile ? globalSourceTag : sourceTag,
        mode,
      );
  }

  #notesDirectory(workdir: string, relative: string, create = false) {
    return directory(
      workdir,
      [chatMemoryDirectory, ...relative.split('/').slice(0, -1)],
      create,
    );
  }

  async globalNotes() {
    const entries =
      (await this.#entries(await realpath(this.#deps.workspace), globalFile)) ??
      [];
    return Buffer.byteLength(bullets(entries)) <= globalBytes ? entries : [];
  }

  /**
   * A chat's notes and the personal notes of the given people, without their
   * source tags, for the read-only console view.
   */
  async view(chat: ChatRef, people: readonly string[]) {
    const workdir = await this.#chatDirectory(chat);
    const read = async (relative?: string) =>
      workdir
        ? ((await this.#entries(workdir, relative)) ?? []).map(untag)
        : [];
    const [notes, ...personal] = await Promise.all([
      read(),
      ...people.map((userId) => read(personFile(userId))),
    ]);
    return {
      chat: notes!,
      people: new Map(
        people.map((userId, index) => [userId, personal[index]!]),
      ),
    };
  }

  /** Global notes without their source tags. */
  async globalView() {
    return (await this.globalNotes()).map((line) =>
      line.replace(globalSourceTag, ''),
    );
  }

  async context(
    chat?: ChatRef,
    people: readonly string[] = [],
  ): Promise<ContextBlock[]> {
    // An unreadable memory file leaves its notes out of the turn instead of failing it.
    const skipped =
      <T>(scope: string, fallback: T) =>
      (error: unknown) => {
        this.#deps.log({
          level: 'warn',
          event: 'memory.context_read_failed',
          scope,
          ...(chat && { adapterId: chat.adapterId, chatId: chat.chatId }),
          error: describeError(error, this.#deps.redact),
        });
        return fallback;
      };
    const [global, workdir] = await Promise.all([
      this.globalNotes().catch(skipped('global', [])),
      chat && this.#chatDirectory(chat).catch(skipped('chat', undefined)),
    ]);
    const blocks: ContextBlock[] = global.length
      ? [
          {
            scope: 'inline',
            source: 'external',
            trust: 'untrusted',
            content: `${globalNotesPrefix}${JSON.stringify({ scope: 'global', content: bullets(global) })}`,
          },
        ]
      : [];
    if (!workdir) return blocks;
    const subjects = [undefined, ...new Set(people)];
    const entries = await Promise.all(
      subjects.map(async (userId) => {
        const entries = await this.#entries(
          workdir,
          userId === undefined ? undefined : personFile(userId),
        ).catch(skipped(userId === undefined ? 'chat' : 'person', undefined));
        const content = bullets(entries ?? []);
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
    for (const entry of entries)
      if (entry)
        blocks.push({
          scope: 'inline',
          source: 'external',
          trust: 'untrusted',
          content: `${chatMemoryPrefix}${JSON.stringify(entry)}`,
        });
    return blocks;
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
    const writeFields = {
      ...properties,
      text: string,
      drop,
      ...(background && { dropChat: drop }),
    };
    const promotion = background
      ? ` ${globalGuidance} ${globalWrite} When saving or editing global notes, an identical chat bullet is removed automatically. Use dropChat to remove chat bullets that state the same fact in different words.`
      : '';
    const exactMatch =
      'match is the complete bullet text without its marker, with or without its source tag.';
    const others =
      'another person’s entries needs the memory grant or owner authority in an addressed turn.';
    return [
      {
        name: 'memory.save',
        description:
          `Save a durable fact stated in this chat. Person scope defaults to the sender and may target the person clearly discussed in the source message. Use memory.edit for an existing bullet. Use drop to remove obsolete bullets in the same file atomically. Limits are 2048 bytes each for global and chat and 1024 bytes per person.` +
          promotion +
          (background
            ? ' Supply sourceSeq for the message stating the fact. A person entry must be sourced from the person themselves.'
            : ' Only the owner may specify another chat.'),
        schema: schema(writeFields, [...required, 'text']),
        run: (args, task) => this.#mutate(turn, 'save', args as Mutation, task),
      },
      {
        name: 'memory.edit',
        description:
          `Replace a matching bullet to correct or consolidate a fact; ${exactMatch} drop removes more obsolete bullets in the same file. Editing ${others}` +
          promotion,
        schema: schema({ ...writeFields, match: string }, [
          ...required,
          'match',
          'text',
        ]),
        run: (args, task) => this.#mutate(turn, 'edit', args as Mutation, task),
      },
      {
        name: 'memory.delete',
        deferred: {
          summary:
            'Forget remembered notes (e.g. "forget that", "delete what you know about me", "that is no longer true").',
        },
        description: `Forget matching bullets (match or drop), or a whole person file with all: true; ${exactMatch} Deleting ${others}`,
        schema: schema(
          { ...properties, match: string, drop, all: { type: 'boolean' } },
          required,
        ),
        run: (args, task) =>
          this.#mutate(turn, 'delete', args as Mutation, task),
      },
      {
        name: 'memory.view',
        deferred: {
          summary:
            'Show what is remembered about a person, this chat, or the agent (e.g. "what do you know about me", "what have you remembered here").',
        },
        readOnly: true,
        description:
          'View stored memory. Anyone can use global scope to read notes about the agent’s identity, character details, and standing global defaults. Person scope defaults to the sender. Use scope chat for the shared notes and list: true for a file listing. Listing chat files or reading another person’s entries requires the memory grant or owner. The owner may specify another chat.',
        schema: schema({
          ...(background
            ? { scope: targetFields.scope, userId: string }
            : properties),
          list: { type: 'boolean' },
        }),
        run: (args, task) =>
          this.#view(turn, args as TargetArgs & { list?: boolean }, task),
      },
    ];
  }

  #target(turn: Turn | Background | undefined, args: TargetArgs) {
    if (!turn)
      throw new ToolFailure(
        "Memory requires the sender's own message in an addressed turn or a schedule that runs in its own chat. Forwarded messages cannot change memory.",
      );
    const owner = 'isOwner' in turn && turn.isOwner();
    const global = args.scope === 'global';
    if (
      global &&
      (args.adapterId !== undefined ||
        args.chatId !== undefined ||
        args.userId !== undefined)
    )
      throw new ToolFailure('Global memory has no chat or person target');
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
    { signal, taskId }: Pick<ToolContext, 'signal' | 'taskId'>,
  ) {
    if (args.scope === 'global') {
      signal.throwIfAborted();
      const entries = await this.globalNotes();
      signal.throwIfAborted();
      return args.list
        ? { files: entries.length ? [globalFile] : [] }
        : { entries };
    }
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
        addressed?.scoped &&
        (args.list || userId !== addressed.source.userId)
      )
        throw new ToolFailure(
          'This turn only sees messages from its own chat. The shared notes of this conversation and other people’s entries can include other chats’ content, so only the sender’s own entries and global notes are available.',
        );
      if (
        addressed?.review &&
        (args.list ||
          (userId !== undefined && userId !== addressed.source.userId))
      )
        throw new ToolFailure(
          'A review reads only the reviewed task’s record, chat-level and global notes, and the sender’s own entries, not other people’s memory.',
        );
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
      // A later edit compares against the version read here.
      if (workdir)
        await this.#deps.parallelWrites?.saw(
          taskId,
          join(
            workdir,
            chatMemoryDirectory,
            userId === undefined ? 'chat.md' : personFile(userId),
          ),
        );
      const entries = workdir
        ? await this.#entries(
            workdir,
            userId === undefined ? undefined : personFile(userId),
          )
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
    { signal, taskId }: Pick<ToolContext, 'signal' | 'taskId'>,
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
    const global = args.scope === 'global';
    const userId =
      args.scope === 'person' ? (args.userId ?? source.userId) : undefined;
    if (args.scope === 'chat' && args.userId !== undefined)
      throw new ToolFailure('Specify scope person for a user ID');
    if (crossChat && args.scope === 'person' && args.userId === undefined)
      throw new ToolFailure('Specify the native user ID in the target chat');
    if (args.dropChat && (!global || !background || operation === 'delete'))
      throw new ToolFailure('Use dropChat when consolidating global notes');
    const forgetKey = global
      ? 'global'
      : userId === undefined
        ? 'chat'
        : `person:${userId}`;
    const validate = () => {
      signal.throwIfAborted();
      const { record, owner } = this.#target(turn, args);
      if (
        global &&
        !this.#deps.isOwner({ ...source.chat, userId: source.userId })
      )
        throw new ToolFailure('Global memory requires an owner source message');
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
    const workdir = await (global
      ? realpath(this.#deps.workspace)
      : this.#chatDirectory(record, true));
    if (!workdir) throw new ToolFailure('Memory directory is unavailable');
    return withWorkspaceChanges(workdir, async () => {
      validate();
      const filename = global
        ? globalFile
        : userId === undefined
          ? 'chat.md'
          : personFile(userId);
      const relative = join(chatMemoryDirectory, filename);
      const path = join(workdir, relative);
      // A plain save appends under the lock and loses no change of another
      // task, so only other tasks keep the version before it.
      await this.#deps.parallelWrites?.check(
        taskId,
        path,
        operation !== 'save' || Boolean(args.drop?.length),
      );
      const file = await this.#entries(
        workdir,
        filename,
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
      const bullet =
        operation === 'delete'
          ? undefined
          : this.#bullet(args.text, source, global);
      if (operation === 'edit') {
        const index = find(previous, args.match!);
        if (removed.has(index))
          throw new ToolFailure('Use each match only once');
        next[index] = bullet!;
      } else if (bullet !== undefined) {
        if (
          !previous.some(
            (line, index) =>
              !removed.has(index) && untag(line) === untag(bullet),
          )
        )
          next.push(bullet);
      }
      const entries = next.filter((_, index) => !removed.has(index));
      const data = bullets(entries);
      if (
        operation !== 'delete' &&
        Buffer.byteLength(data) >
          (global
            ? globalBytes
            : userId === undefined
              ? chatBytes
              : personBytes)
      )
        throw new ToolFailure(
          'Memory file is full. Merge or drop less useful bullets and retry.',
        );
      const changed = args.all
        ? file !== undefined
        : entries.length !== previous.length ||
          entries.some((entry, index) => entry !== previous[index]);
      if (data && changed) await this.#notesDirectory(workdir, filename, true);
      validate();
      if (data && changed)
        await writeWorkspaceFile(path, data, 0o600, validate);
      else if (changed)
        await unlink(path).catch((error: unknown) => {
          if (!missing(error)) throw error;
        });
      if (changed) await this.#deps.parallelWrites?.saw(taskId, path);
      // An addition reaches resumed sessions as the scope's new version. A
      // forgotten, rewritten, or merged bullet must leave the context, so the
      // session starts anew whenever an earlier bullet is gone.
      if (
        operation === 'delete' ||
        previous.some((entry) => !entries.includes(entry))
      )
        for (const chat of global ? this.#deps.store.listChats() : [record]) {
          if (operation === 'delete')
            this.#deps.store.setMemoryForget(chat, forgetKey, source.seq);
          if (!global || (chat.incognitoId === null && !chat.migratedToChatId))
            this.#deps.invalidate(chat);
        }
      if (changed && !global)
        await recordWorkspace(workdir, source.userId, relative, {
          chat: { adapterId: record.adapterId, chatId: record.chatId },
          source: turn!.chat,
          messageId: source.messageId,
        });
      const promoted =
        global && background && bullet !== undefined
          ? await this.#dropPromoted(
              record,
              [untag(bullet), ...(args.dropChat ?? [])],
              source,
              validate,
            )
          : false;
      return { path: relative, changed: changed || promoted };
    });
  }

  async #dropPromoted(
    chat: ChatRef,
    matches: string[],
    source: Source,
    validate: () => void,
  ) {
    const workdir = await this.#chatDirectory(chat);
    if (!workdir) return false;
    return withWorkspaceChanges(workdir, async () => {
      validate();
      const previous = await this.#entries(workdir, 'chat.md', 'delete');
      if (!previous) return false;
      const entries = previous.filter(
        (entry) => !matches.includes(entry) && !matches.includes(untag(entry)),
      );
      if (entries.length === previous.length) return false;
      const relative = join(chatMemoryDirectory, 'chat.md');
      const path = join(workdir, relative);
      validate();
      if (entries.length)
        await writeWorkspaceFile(path, bullets(entries), 0o600, validate);
      else await unlink(path);
      this.#deps.invalidate(chat);
      await recordWorkspace(workdir, source.userId, relative, {
        chat: { adapterId: chat.adapterId, chatId: chat.chatId },
        source: source.chat,
        messageId: source.messageId,
      });
      return true;
    });
  }

  #bullet(
    text: string | undefined,
    { chat, messageId, time }: Source,
    global: boolean,
  ) {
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
      ? encodeSourceId(encodeURIComponent(messageId))
      : messageId;
    const origin = global
      ? `, chat ${encodeSourceId(pathId(chat.adapterId))}/${encodeSourceId(pathId(chat.chatId))}`
      : '';
    return `${text} (${new Date(time).toISOString().slice(0, 10)}, msg ${id}${origin})`;
  }
}
