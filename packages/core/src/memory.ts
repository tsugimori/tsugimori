import type { Config } from '@tsugimori/config';
import type {
  ChatRef,
  ContextBlock,
  PrincipalRef,
  ToolContext,
  ToolDefinition,
} from '@tsugimori/plugin-sdk';
import type { ChatRecord, Store } from '@tsugimori/storage';

import {
  pathId,
  withWorkspaceChanges,
  writeWorkspaceFile,
} from '@tsugimori/plugin-sdk';
import { chatMemoryDirectory, ToolFailure } from '@tsugimori/plugin-sdk';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  unlink,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { Logger } from './hooks.ts';
import type { ParallelWrites } from './parallel-writes.ts';

import { describeError } from './errors.ts';
import { systemMessages } from './system-messages.ts';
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

type TargetArgs = {
  adapterId?: string;
  chatId?: string;
  scope?: 'chat' | 'global' | 'person';
  userId?: string;
};

type Mutation = TargetArgs & {
  all?: boolean;
  drop?: string[];
  match?: string;
  text?: string;
};

/** The sections of a memory file, in file order. `pending` collects new bullets until a rewrite sorts them. */
export const memorySections = [
  'people',
  'preferences',
  'ongoing',
  'background',
  'pending',
] as const;
export type MemorySection = (typeof memorySections)[number];
/** The sections a rewrite fills; it sorts every pending bullet into them. */
const rewriteSections = memorySections.filter(
  (section) => section !== 'pending',
);

/** One bullet of a memory file: its text with its source tag, and its section. */
export type MemoryEntry = { line: string; section: MemorySection };

/** A memory file that a consolidation pass may rewrite as a whole. */
export interface MemoryPassFile {
  /** The chat whose directory holds the file; for global notes, the pass's chat. */
  chat: ChatRef;
  /** The file as the pass last read it, compared before a rewrite. */
  content: string;
  entries: MemoryEntry[];
  /** Path below the memory directory, such as `chat.md` or `people/alice.md`. */
  filename: string;
  scope: 'chat' | 'global' | 'person';
  /** Set for a person file of someone whose messages the pass reads. */
  userId?: string;
  workdir: string;
}

/** A background consolidation or reorganization pass over whole memory files. */
export interface MemoryPass {
  chat: ChatRecord;
  /** Whether a selected source message is still unchanged and eligible. */
  current(seq: number): boolean;
  /** Keyed by the name the pass shows, such as `chat.md` or `global.md`. */
  files: Map<string, MemoryPassFile>;
  /** The message ID recorded in the chat's Git history for a rewrite. */
  messageId: string;
  sources: ReadonlyMap<number, Source>;
}

type RewriteEntry = { from?: number[]; sourceSeq?: number; text: string };
type RewriteArgs = {
  files: {
    file: string;
    sections: Partial<Record<MemorySection, RewriteEntry[]>>;
  }[];
};

const personBytes = 2048;
const chatBytes = 4096;
const globalBytes = 4096;
const globalFile = 'global.md';
const sourceTag = / \(\d{4}-\d{2}-\d{2}, msg [^)]+\)$/u;
const globalSourceTag =
  / \(\d{4}-\d{2}-\d{2}, msg [^\s)]+, chat [^/\s)]+\/[^/\s)]+\)$/u;
/** A bullet that ends on a date, such as `（到 2026-12-20）` or `(until 2026-12-20)`. */
const deadline = /[（(](?:到|until) ?(\d{4}-\d{2}-\d{2})[）)]/u;

const headingSections = new Map<string, MemorySection>(
  (['en', 'zh-TW'] as const).flatMap((locale) =>
    memorySections.map(
      (section) =>
        [systemMessages(locale).memory.sections[section], section] as const,
    ),
  ),
);

const string = { type: 'string', minLength: 1, maxLength: 2048 };
const targetFields = {
  scope: { enum: ['chat', 'global', 'person'] },
  userId: string,
  chatId: string,
  adapterId: string,
};

/** How to word a bullet; the save and edit tools and every consolidation pass share it. */
export const memoryWriting =
  'Write one fact per bullet in about 50 characters (about 50 Chinese characters), using people’s names instead of platform IDs and absolute dates instead of relative ones such as “next Thursday”. End a bullet that matters only until a date with “（到 YYYY-MM-DD）” in Chinese notes or “(until YYYY-MM-DD)” otherwise; the gateway deletes it after that date. Skip appearance, photo details and one-off requests. Merge by rewriting into one shorter bullet, never by appending to an existing one. Keep a fact in one place: not in both the chat notes and a person’s notes. The gateway adds the source date and message, so never write them, or IDs, into the text.';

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

/** Entries in file order: by section, keeping their order within it. */
function ordered(entries: readonly MemoryEntry[]) {
  return memorySections.flatMap((section) =>
    entries.filter((entry) => entry.section === section),
  );
}

/** A memory file's content: each non-empty section under its heading. */
export function renderMemory(
  entries: readonly MemoryEntry[],
  locale: Config['locale'],
) {
  const headings = systemMessages(locale).memory.sections;
  return memorySections
    .flatMap((section) => {
      const lines = entries
        .filter((entry) => entry.section === section)
        .map(({ line }) => line);
      return lines.length ? [`## ${headings[section]}\n${bullets(lines)}`] : [];
    })
    .join('\n');
}

/** Parses a memory file; a line outside a known section or without a source tag is malformed. */
export function parseMemory(
  content: string,
  tag: RegExp,
  malformed: (line: number) => void,
) {
  let section: MemorySection | undefined;
  const entries: MemoryEntry[] = [];
  content.split(/\r?\n/u).forEach((line, index) => {
    if (!line) return;
    if (line.startsWith('## ')) {
      section = headingSections.get(line.slice(3).trim());
      if (!section) malformed(index + 1);
    } else if (section && line.startsWith('- ') && tag.test(line))
      entries.push({ line: line.slice(2), section });
    else malformed(index + 1);
  });
  return entries;
}

/** The date in the time zone, as `YYYY-MM-DD`. */
export function localDate(time: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(time);
  const part = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/** Whether a bullet's `（到 YYYY-MM-DD）` date lies before `today`. */
export function expiredEntry(line: string, today: string) {
  const until = deadline.exec(untag(line))?.[1];
  return until !== undefined && until < today;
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

/** A memory file's text; `forget` only checks that it is a regular file. */
async function readText(path: string, mode?: 'delete' | 'forget') {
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
    if (mode === 'forget') return '';
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}

function find(entries: readonly MemoryEntry[], match: string) {
  const matches = entries.flatMap(({ line }, index) =>
    line === match || untag(line) === match ? [index] : [],
  );
  if (matches.length !== 1)
    throw new ToolFailure(
      matches.length
        ? 'More than one memory bullet matches'
        : 'No memory bullet matches',
    );
  return matches[0]!;
}

function sameEntries(a: readonly MemoryEntry[], b: readonly MemoryEntry[]) {
  return (
    a.length === b.length &&
    a.every(
      (entry, index) =>
        entry.line === b[index]!.line && entry.section === b[index]!.section,
    )
  );
}

interface Dependencies {
  invalidate(chat: ChatRef): void;
  isOwner(principal: PrincipalRef): boolean;
  /** The workspace locale, which names the sections of files the gateway writes. */
  locale(): Config['locale'];
  log: Logger;
  now(): number;
  /** Detects chat memory that another running task changed before a write. */
  parallelWrites?: Pick<ParallelWrites, 'check' | 'saw'>;
  /** The parent chat whose notes a thread reads but cannot change. */
  parentChat?(chat: ChatRef): ChatRef | undefined;
  /** Removes configured secrets from logged errors. */
  redact(text: string): string;
  store: Store;
  /** The threads that read a chat's notes as their parent chat's. */
  threads?(chat: ChatRef): readonly ChatRef[];
  /** The workspace time zone, which decides when a dated bullet expires. */
  timezone(): string;
  workspace: string;
}

/** A loaded memory file: its text and its current entries, without expired ones. */
type Loaded = { content: string; entries: MemoryEntry[]; expired: number };

const chatMemoryPrefix = 'Chat memory ';

const globalNotesPrefix = 'Global notes ';

const memoryFilePrefix = 'Memory file ';

/** Tells the agent how memory blocks of a continued session relate. */
export const memoryGuidance =
  "Global notes and Chat memory blocks each hold the complete notes of one scope: global, the chat, the parent chat of a thread, or one person. A thread reads its parent chat's notes (scope parent-chat) but cannot change them; memory tools in a thread change the thread's own notes, and the parent chat's notes are changed from the parent chat. A continued conversation sends a scope again only after it changes, and the latest block of a scope replaces every earlier one.";

const parentMemoryFailure =
  'That bullet is in the parent chat’s memory, which this thread reads but cannot change. Tell the user to change it from the parent chat.';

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
    if (entry.scope === 'chat' || entry.scope === 'parent-chat')
      return entry.scope;
    return entry.scope === 'person' && typeof entry.userId === 'string'
      ? `person:${entry.userId}`
      : undefined;
  } catch {
    return;
  }
}

/** Workspace-relative paths of every memory file: global notes, then each chat's files. */
export async function memoryFiles(workspace: string) {
  const list = async (path: string) =>
    readdir(path, { withFileTypes: true }).catch((error: unknown) => {
      if (missing(error)) return [];
      throw error;
    });
  const files: string[] = [];
  if (
    (await list(join(workspace, chatMemoryDirectory))).some(
      (entry) => entry.isFile() && entry.name === globalFile,
    )
  )
    files.push(join(chatMemoryDirectory, globalFile));
  for (const adapter of await list(join(workspace, 'chats'))) {
    if (!adapter.isDirectory()) continue;
    for (const chat of await list(join(workspace, 'chats', adapter.name))) {
      if (!chat.isDirectory()) continue;
      const memory = join(
        'chats',
        adapter.name,
        chat.name,
        chatMemoryDirectory,
      );
      const entries = await list(join(workspace, memory));
      if (entries.some((entry) => entry.isFile() && entry.name === 'chat.md'))
        files.push(join(memory, 'chat.md'));
      if (
        !entries.some((entry) => entry.isDirectory() && entry.name === 'people')
      )
        continue;
      for (const person of await list(join(workspace, memory, 'people')))
        if (person.isFile() && person.name.endsWith('.md'))
          files.push(join(memory, 'people', person.name));
    }
  }
  return files;
}

/** Where `/memory reorganize` keeps a snapshot, outside every chat's and sandbox's reach. */
export function memorySnapshotDirectory(workspace: string, stamp: string) {
  return join(workspace, 'data', 'backups', 'memory', stamp);
}

/**
 * Copies every memory file to `data/backups/memory/<stamp>/` under its
 * workspace-relative path, and returns those paths.
 */
export async function snapshotMemory(workspace: string, stamp: string) {
  const files = await memoryFiles(workspace);
  const root = memorySnapshotDirectory(workspace, stamp);
  await mkdir(dirname(root), { recursive: true, mode: 0o700 });
  await mkdir(root, { mode: 0o700 });
  for (const file of files) {
    const target = join(root, file);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await copyFile(join(workspace, file), target, constants.COPYFILE_EXCL);
  }
  return files;
}

/**
 * Puts the bullets of a memory file without section headings under the
 * pending section, unchanged, so the next rewrite sorts them. Returns the
 * new content, or undefined when the file already has sections or is empty.
 */
export function sectionedMemory(content: string, locale: Config['locale']) {
  const lines = content.split(/\r?\n/u).filter(Boolean);
  if (!lines.length || lines.some((line) => line.startsWith('## '))) return;
  return `## ${systemMessages(locale).memory.sections.pending}\n${lines.map((line) => `${line}\n`).join('')}`;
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

  #today() {
    return localDate(this.#deps.now(), this.#deps.timezone());
  }

  async #load(
    workdir: string,
    relative = 'chat.md',
    mode?: 'delete' | 'forget',
  ): Promise<Loaded | undefined> {
    const path = await this.#notesDirectory(workdir, relative);
    if (!path) return;
    const content = await readText(
      join(workdir, chatMemoryDirectory, relative),
      mode,
    );
    if (content === undefined) return;
    const parsed = parseMemory(
      content,
      relative === globalFile ? globalSourceTag : sourceTag,
      (line) =>
        this.#deps.log({
          level: 'warn',
          event: 'memory.malformed_bullet',
          target: relative,
          reason: `Line ${line}`,
        }),
    );
    const today = this.#today();
    const entries = parsed.filter(({ line }) => !expiredEntry(line, today));
    return { content, entries, expired: parsed.length - entries.length };
  }

  #notesDirectory(workdir: string, relative: string, create = false) {
    return directory(
      workdir,
      [chatMemoryDirectory, ...relative.split('/').slice(0, -1)],
      create,
    );
  }

  #render(entries: readonly MemoryEntry[]) {
    return renderMemory(entries, this.#deps.locale());
  }

  #limit(global: boolean, person: boolean) {
    return global ? globalBytes : person ? personBytes : chatBytes;
  }

  async #globalLoaded() {
    const workspace = await realpath(this.#deps.workspace);
    const loaded = await this.#load(workspace, globalFile);
    if (loaded?.expired) this.#purge(workspace, globalFile);
    return loaded &&
      Buffer.byteLength(this.#render(loaded.entries)) <= globalBytes
      ? loaded.entries
      : [];
  }

  /** Global bullets in file order, with their source tags. */
  async globalNotes() {
    return ordered(await this.#globalLoaded()).map(({ line }) => line);
  }

  /**
   * A chat's notes and the personal notes of the given people, without their
   * source tags, for the read-only console view.
   */
  async view(chat: ChatRef, people: readonly string[]) {
    const workdir = await this.#chatDirectory(chat);
    const read = async (relative?: string) =>
      workdir
        ? ordered((await this.#load(workdir, relative))?.entries ?? []).map(
            ({ line }) => untag(line),
          )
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

  /**
   * Removes expired bullets from a file in the background, so reading
   * memory for a turn never waits for the write.
   */
  #purge(workdir: string, filename: string, chat?: ChatRef) {
    void withWorkspaceChanges(workdir, async () => {
      const loaded = await this.#load(workdir, filename);
      if (!loaded?.expired) return;
      const relative = join(chatMemoryDirectory, filename);
      const path = join(workdir, relative);
      if (loaded.entries.length)
        await writeWorkspaceFile(path, this.#render(loaded.entries));
      else await unlink(path);
      if (chat)
        await recordWorkspace(workdir, 'tsugimori', relative, {
          chat,
          source: chat,
        });
    }).catch((error: unknown) =>
      this.#deps.log({
        level: 'warn',
        event: 'memory.expiry_failed',
        target: filename,
        ...(chat && { adapterId: chat.adapterId, chatId: chat.chatId }),
        error: describeError(error, this.#deps.redact),
      }),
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
      this.#globalLoaded().catch(skipped('global', [])),
      chat && this.#chatDirectory(chat).catch(skipped('chat', undefined)),
    ]);
    const blocks: ContextBlock[] = global.length
      ? [
          {
            scope: 'inline',
            source: 'external',
            trust: 'untrusted',
            content: `${globalNotesPrefix}${JSON.stringify({ scope: 'global', content: this.#render(global) })}`,
          },
        ]
      : [];
    if (!workdir) return blocks;
    const subjects = [undefined, ...new Set(people)];
    const entries = await Promise.all(
      subjects.map(async (userId) => {
        const filename = userId === undefined ? 'chat.md' : personFile(userId);
        const loaded = await this.#load(workdir, filename).catch(
          skipped(userId === undefined ? 'chat' : 'person', undefined),
        );
        if (loaded?.expired) this.#purge(workdir, filename, chat);
        const content = this.#render(loaded?.entries ?? []);
        if (Buffer.byteLength(content) > this.#limit(false, Boolean(userId)))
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
    const parent =
      chat && (await this.#parentNotes(chat).catch(skipped('parent-chat', [])));
    const parentContent = this.#render(parent ?? []);
    if (parentContent && Buffer.byteLength(parentContent) <= chatBytes)
      entries.push({ scope: 'parent-chat', content: parentContent });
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

  /** The current notes of a thread's parent chat, which the thread reads but cannot change. */
  async #parentNotes(chat: ChatRef): Promise<readonly MemoryEntry[]> {
    const parent = this.#deps.parentChat?.(chat);
    const workdir = parent && (await this.#chatDirectory(parent));
    return workdir ? ((await this.#load(workdir))?.entries ?? []) : [];
  }

  tools(turn?: Turn): ToolDefinition[] {
    const drop = {
      type: 'array',
      items: string,
      uniqueItems: true,
      maxItems: 100,
    };
    const writeFields = { ...targetFields, text: string, drop };
    const exactMatch =
      'match is the complete bullet text without its marker, with or without its source tag.';
    const others =
      'another person’s entries needs the memory grant or owner authority in an addressed turn.';
    return [
      {
        name: 'memory.save',
        description: `Save a durable fact stated in this chat. Person scope defaults to the sender and may target the person clearly discussed in the source message. New bullets go to the file's to-sort section until background consolidation sorts them. Use memory.edit for an existing bullet. Use drop to remove obsolete bullets in the same file atomically. Limits are 4096 bytes each for global and chat and 2048 bytes per person. ${memoryWriting} Only the owner may specify another chat.`,
        schema: schema(writeFields, ['scope', 'text']),
        run: (args, task) => this.#mutate(turn, 'save', args as Mutation, task),
      },
      {
        name: 'memory.edit',
        description: `Replace a matching bullet to correct or consolidate a fact; ${exactMatch} drop removes more obsolete bullets in the same file. Editing ${others} ${memoryWriting}`,
        schema: schema({ ...writeFields, match: string }, [
          'scope',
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
          { ...targetFields, match: string, drop, all: { type: 'boolean' } },
          ['scope'],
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
          'View stored memory by section. Anyone can use global scope to read notes about the agent’s identity, character details, and standing global defaults. Person scope defaults to the sender. Use scope chat for the shared notes and list: true for a file listing. Listing chat files or reading another person’s entries requires the memory grant or owner. The owner may specify another chat.',
        schema: schema({ ...targetFields, list: { type: 'boolean' } }),
        run: (args, task) =>
          this.#view(turn, args as TargetArgs & { list?: boolean }, task),
      },
    ];
  }

  #target(turn: Turn | undefined, args: TargetArgs) {
    if (!turn)
      throw new ToolFailure(
        "Memory requires the sender's own message in an addressed turn or a schedule that runs in its own chat. Forwarded messages cannot change memory.",
      );
    const owner = turn.isOwner();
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

  /** Bullets grouped under their section headings, leaving out empty sections. */
  #sections(entries: readonly MemoryEntry[]) {
    const headings = systemMessages(this.#deps.locale()).memory.sections;
    return Object.fromEntries(
      memorySections.flatMap((section) => {
        const lines = entries
          .filter((entry) => entry.section === section)
          .map(({ line }) => line);
        return lines.length ? [[headings[section], lines]] : [];
      }),
    );
  }

  async #view(
    turn: Turn | undefined,
    args: TargetArgs & { list?: boolean },
    { signal, taskId }: Pick<ToolContext, 'signal' | 'taskId'>,
  ) {
    if (args.scope === 'global') {
      signal.throwIfAborted();
      const entries = await this.#globalLoaded();
      signal.throwIfAborted();
      return args.list
        ? { files: entries.length ? [globalFile] : [] }
        : { sections: this.#sections(entries) };
    }
    const { record, crossChat } = this.#target(turn, args);
    const userId =
      args.scope === 'chat'
        ? undefined
        : (args.userId ?? (crossChat ? undefined : turn?.source.userId));
    const validate = () => {
      signal.throwIfAborted();
      const { owner } = this.#target(turn, args);
      if (turn?.scoped && (args.list || userId !== turn.source.userId))
        throw new ToolFailure(
          'This turn only sees messages from its own chat. The shared notes of this conversation and other people’s entries can include other chats’ content, so only the sender’s own entries and global notes are available.',
        );
      if (
        turn?.review &&
        (args.list || (userId !== undefined && userId !== turn.source.userId))
      )
        throw new ToolFailure(
          'A review reads only the reviewed task’s record, chat-level and global notes, and the sender’s own entries, not other people’s memory.',
        );
      if (
        turn &&
        !owner &&
        !turn.canManage() &&
        (args.list || (userId !== undefined && userId !== turn.source.userId))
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
      const filename = userId === undefined ? 'chat.md' : personFile(userId);
      // A later edit compares against the version read here.
      if (workdir)
        await this.#deps.parallelWrites?.saw(
          taskId,
          join(workdir, chatMemoryDirectory, filename),
        );
      const loaded = workdir ? await this.#load(workdir, filename) : undefined;
      validate();
      return { sections: this.#sections(loaded?.entries ?? []) };
    }
    const dir =
      workdir && (await directory(workdir, [chatMemoryDirectory, 'people']));
    const people = dir
      ? (await readdir(dir, { withFileTypes: true }))
          .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
          .map(({ name }) => `people/${name}`)
          .sort()
      : [];
    const hasChat = workdir && (await this.#load(workdir))?.entries.length;
    validate();
    return { files: hasChat ? ['chat.md', ...people] : people };
  }

  async #mutate(
    turn: Turn | undefined,
    operation: 'save' | 'edit' | 'delete',
    args: Mutation,
    { signal, taskId }: Pick<ToolContext, 'signal' | 'taskId'>,
  ) {
    const { record } = this.#target(turn, args);
    const source = turn!.source;
    const global = args.scope === 'global';
    const userId =
      args.scope === 'person' ? (args.userId ?? source.userId) : undefined;
    if (args.scope === 'chat' && args.userId !== undefined)
      throw new ToolFailure('Specify scope person for a user ID');
    const forgetKey = global
      ? 'global'
      : userId === undefined
        ? 'chat'
        : `person:${userId}`;
    const validate = () => {
      signal.throwIfAborted();
      const { owner, crossChat } = this.#target(turn, args);
      if (crossChat && args.scope === 'person' && args.userId === undefined)
        throw new ToolFailure('Specify the native user ID in the target chat');
      if (
        global &&
        !this.#deps.isOwner({ ...source.chat, userId: source.userId })
      )
        throw new ToolFailure('Global memory requires an owner source message');
      if (userId !== undefined && userId !== source.userId && turn) {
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
      const file = await this.#load(
        workdir,
        filename,
        operation === 'delete' ? (args.all ? 'forget' : 'delete') : undefined,
      );
      const previous = file?.entries ?? [];
      const next = [...previous];
      const matches = args.drop ?? [];
      // A bullet of the parent chat's notes is the parent chat's to change.
      const unmatched = [
        ...(args.match === undefined ? [] : [args.match]),
        ...matches,
      ].filter(
        (match) =>
          !previous.some(({ line }) => line === match || untag(line) === match),
      );
      if (!global && userId === undefined && unmatched.length) {
        const parent = await this.#parentNotes(record);
        if (
          unmatched.some((match) =>
            parent.some(({ line }) => line === match || untag(line) === match),
          )
        )
          throw new ToolFailure(parentMemoryFailure);
      }
      const removed =
        operation === 'delete'
          ? new Set(
              previous.flatMap(({ line }, index) =>
                [...matches, args.match].some(
                  (match) => line === match || untag(line) === match,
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
        next[index] = { line: bullet!, section: previous[index]!.section };
      } else if (bullet !== undefined) {
        if (
          !previous.some(
            ({ line }, index) =>
              !removed.has(index) && untag(line) === untag(bullet),
          )
        )
          next.push({ line: bullet, section: 'pending' });
      }
      const entries = next.filter((_, index) => !removed.has(index));
      const data = this.#render(entries);
      if (
        operation !== 'delete' &&
        Buffer.byteLength(data) > this.#limit(global, userId !== undefined)
      )
        throw new ToolFailure(
          'Memory file is full. Merge or drop less useful bullets and retry.',
        );
      const changed = args.all
        ? file !== undefined
        : Boolean(file?.expired) || !sameEntries(entries, previous);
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
      const lines = new Set(entries.map(({ line }) => line));
      if (
        operation === 'delete' ||
        previous.some(({ line }) => !lines.has(line))
      )
        for (const chat of global ? this.#deps.store.listChats() : [record]) {
          if (operation === 'delete')
            this.#deps.store.setMemoryForget(chat, forgetKey, source.seq);
          if (!global || (chat.incognitoId === null && !chat.migratedToChatId))
            this.#deps.invalidate(chat);
        }
      // Threads that read these notes as their parent chat's start anew too.
      if (
        !global &&
        userId === undefined &&
        previous.some(({ line }) => !lines.has(line))
      )
        for (const thread of this.#deps.threads?.(record) ?? [])
          this.#deps.invalidate(thread);
      if (changed && !global)
        await recordWorkspace(workdir, source.userId, relative, {
          chat: { adapterId: record.adapterId, chatId: record.chatId },
          source: turn!.chat,
          messageId: source.messageId,
        });
      return { path: relative, changed };
    });
  }

  /**
   * The files a consolidation pass reads: global notes when `global` is set,
   * the chat's notes when `chat` is set, and the person files of `people`.
   * Files that do not exist yet are included empty, so the pass can create them.
   */
  async passFiles(
    chat: ChatRef,
    {
      global,
      notes,
      people = [],
    }: { global: boolean; notes: boolean; people?: readonly string[] },
  ) {
    const files = new Map<string, MemoryPassFile>();
    const add = async (
      name: string,
      file: Omit<MemoryPassFile, 'content' | 'entries'>,
    ) => {
      const loaded = await this.#load(file.workdir, file.filename);
      files.set(name, {
        ...file,
        content: loaded?.content ?? '',
        entries: ordered(loaded?.entries ?? []),
      });
    };
    if (global)
      await add(globalFile, {
        chat,
        filename: globalFile,
        scope: 'global',
        workdir: await realpath(this.#deps.workspace),
      });
    if (!notes && !people.length) return files;
    const workdir = await this.#chatDirectory(chat, true);
    if (!workdir) throw new Error('Memory directory is unavailable');
    if (notes)
      await add('chat.md', {
        chat,
        filename: 'chat.md',
        scope: 'chat',
        workdir,
      });
    for (const userId of new Set(people)) {
      const filename = personFile(userId);
      await add(filename, {
        chat,
        filename,
        scope: 'person',
        userId,
        workdir,
      });
    }
    return files;
  }

  /**
   * One memory file for `/memory reorganize`: global notes when `filename`
   * is undefined, else a file below the chat's memory directory.
   */
  async reorganizeFile(chat: ChatRef, filename?: string) {
    const workdir =
      filename === undefined
        ? await realpath(this.#deps.workspace)
        : await this.#chatDirectory(chat);
    if (!workdir) throw new Error('Memory directory is unavailable');
    const name = filename ?? globalFile;
    const loaded = await this.#load(workdir, name);
    return new Map<string, MemoryPassFile>([
      [
        name,
        {
          chat,
          content: loaded?.content ?? '',
          entries: ordered(loaded?.entries ?? []),
          filename: name,
          scope:
            filename === undefined
              ? 'global'
              : name.startsWith('people/')
                ? 'person'
                : 'chat',
          workdir,
        },
      ],
    ]);
  }

  /** One context block per pass file, with numbered bullets a rewrite refers to. */
  passBlocks(files: ReadonlyMap<string, MemoryPassFile>): ContextBlock[] {
    return [...files].map(([name, file]) => ({
      scope: 'turn',
      source: 'external',
      trust: 'untrusted',
      content: `${memoryFilePrefix}${JSON.stringify({
        file: name,
        scope: file.scope,
        ...(file.userId !== undefined && { userId: file.userId }),
        sections: Object.fromEntries(
          memorySections.flatMap((section) => {
            const entries = file.entries.flatMap((entry, index) =>
              entry.section === section
                ? [
                    {
                      id: index + 1,
                      text: untag(entry.line),
                      date: sourceTag.exec(entry.line)?.[0].slice(2, 12),
                    },
                  ]
                : [],
            );
            return entries.length ? [[section, entries]] : [];
          }),
        ),
      })}`,
    }));
  }

  /** The tool that writes whole memory files for a consolidation pass. */
  rewriteTool(pass: MemoryPass): ToolDefinition {
    const entry = schema(
      {
        text: { type: 'string', minLength: 1, maxLength: 512 },
        from: {
          type: 'array',
          items: { type: 'integer', minimum: 1 },
          uniqueItems: true,
          maxItems: 50,
        },
        sourceSeq: { type: 'integer', minimum: 1 },
      },
      ['text'],
    );
    const list = { type: 'array', items: entry, maxItems: 100 };
    return {
      name: 'memory.rewrite',
      description: `Replace whole memory files with a rewritten version. Each file lists every bullet it keeps, sorted into the sections people (people and relationships), preferences (preferences and agreements), ongoing (ongoing matters) and background (other background); a bullet left out is deleted, and the pending section is always emptied. Each bullet names its origin: from lists the ids of the current bullets of the same file it restates or merges, and sourceSeq names the new message stating it. ${memoryWriting} Limits are 4096 bytes for global and chat and 2048 bytes per person. Rewrite only files that need a change; when a file changed since it was read, the call says so and shows its current version to rewrite again.`,
      schema: schema(
        {
          files: {
            type: 'array',
            minItems: 1,
            maxItems: pass.files.size,
            items: schema(
              {
                file: { enum: [...pass.files.keys()] },
                sections: schema(
                  Object.fromEntries(
                    rewriteSections.map((section) => [section, list]),
                  ),
                ),
              },
              ['file', 'sections'],
            ),
          },
        },
        ['files'],
      ),
      run: (args, task) => this.#rewrite(pass, args as RewriteArgs, task),
    };
  }

  #rewriteEntries(
    pass: MemoryPass,
    file: MemoryPassFile,
    sections: RewriteArgs['files'][number]['sections'],
  ) {
    const global = file.scope === 'global';
    const forgetKey = global
      ? 'global'
      : file.scope === 'chat'
        ? 'chat'
        : file.userId === undefined
          ? undefined
          : `person:${file.userId}`;
    const today = this.#today();
    const entries: MemoryEntry[] = [];
    for (const section of rewriteSections)
      for (const { text, from = [], sourceSeq } of sections[section] ?? []) {
        let line: string;
        if (sourceSeq !== undefined) {
          const source = pass.sources.get(sourceSeq);
          if (!source || !pass.current(sourceSeq))
            throw new ToolFailure(
              `Message ${sourceSeq} is not available for consolidation`,
            );
          if (
            forgetKey === undefined ||
            sourceSeq <= (pass.chat.memoryForgetThrough?.[forgetKey] ?? 0)
          )
            throw new ToolFailure(
              `Message ${sourceSeq} came before a request to forget these notes`,
            );
          if (file.scope === 'person' && source.userId !== file.userId)
            throw new ToolFailure('A person entry must come from that person');
          if (
            global &&
            !this.#deps.isOwner({ ...source.chat, userId: source.userId })
          )
            throw new ToolFailure(
              'Global memory requires an owner source message',
            );
          line = this.#bullet(text, source, global);
        } else {
          const origins = from.map((id) => {
            const origin = file.entries[id - 1];
            if (!origin)
              throw new ToolFailure(`${file.filename} has no bullet ${id}`);
            return origin.line;
          });
          if (!origins.length)
            throw new ToolFailure(
              'Give each bullet from or sourceSeq, so it keeps a source',
            );
          // The latest source among the merged bullets dates the new one.
          const tag = origins
            .map((origin) => sourceTag.exec(origin)![0])
            .reduce((latest, next) =>
              next.slice(2, 12) >= latest.slice(2, 12) ? next : latest,
            );
          line = `${this.#text(text)}${tag}`;
        }
        if (
          !expiredEntry(line, today) &&
          !entries.some((entry) => untag(entry.line) === untag(line))
        )
          entries.push({ line, section });
      }
    const data = this.#render(entries);
    if (Buffer.byteLength(data) > this.#limit(global, file.scope === 'person'))
      throw new ToolFailure(
        `${file.filename} would exceed its limit. Merge or drop less useful bullets and retry.`,
      );
    return entries;
  }

  async #rewrite(
    pass: MemoryPass,
    args: RewriteArgs,
    { signal }: Pick<ToolContext, 'signal' | 'taskId'>,
  ) {
    const names = args.files.map(({ file }) => file);
    if (new Set(names).size !== names.length)
      throw new ToolFailure('Rewrite each file once per call');
    const planned = args.files.map(({ file: name, sections }) => {
      const file = pass.files.get(name);
      if (!file) throw new ToolFailure(`${name} is not part of this pass`);
      return {
        name,
        file,
        entries: this.#rewriteEntries(pass, file, sections),
      };
    });
    const results: Record<string, 'changed' | 'unchanged' | 'conflict'> = {};
    const stale: string[] = [];
    for (const { name, file, entries } of planned) {
      signal.throwIfAborted();
      results[name] = await withWorkspaceChanges(file.workdir, async () => {
        signal.throwIfAborted();
        const current = await this.#load(file.workdir, file.filename);
        if ((current?.content ?? '') !== file.content) {
          file.content = current?.content ?? '';
          file.entries = ordered(current?.entries ?? []);
          return 'conflict';
        }
        const data = this.#render(entries);
        if (data === file.content) return 'unchanged';
        const relative = join(chatMemoryDirectory, file.filename);
        const path = join(file.workdir, relative);
        if (data) {
          await this.#notesDirectory(file.workdir, file.filename, true);
          await writeWorkspaceFile(path, data, 0o600, () =>
            signal.throwIfAborted(),
          );
        } else
          await unlink(path).catch((error: unknown) => {
            if (!missing(error)) throw error;
          });
        const lines = new Set(entries.map(({ line }) => line));
        const removed = file.entries.some(({ line }) => !lines.has(line));
        file.content = data;
        file.entries = entries;
        // A rewrite drops earlier bullets, so those sessions start anew.
        if (removed)
          for (const chat of file.scope === 'global'
            ? this.#deps.store
                .listChats()
                .filter(
                  ({ incognitoId, migratedToChatId }) =>
                    incognitoId === null && !migratedToChatId,
                )
            : file.scope === 'chat'
              ? [file.chat, ...(this.#deps.threads?.(file.chat) ?? [])]
              : [file.chat])
            this.#deps.invalidate(chat);
        if (file.scope !== 'global')
          await recordWorkspace(file.workdir, 'tsugimori', relative, {
            chat: file.chat,
            source: pass.chat,
            messageId: pass.messageId,
          });
        return 'changed';
      });
      if (results[name] === 'conflict') stale.push(name);
    }
    if (stale.length)
      throw new ToolFailure(
        `Not saved because they changed while you were consolidating: ${stale.join(', ')}. Rewrite them again from these current versions, whose bullet ids replace the earlier ones. Other files: ${JSON.stringify(results)}.\n${this.passBlocks(
          new Map(stale.map((name) => [name, pass.files.get(name)!])),
        )
          .map(({ content }) => content)
          .join('\n')}`,
      );
    return { files: results };
  }

  #text(text: string | undefined) {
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
    return text;
  }

  #bullet(
    text: string | undefined,
    { chat, messageId, time }: Source,
    global: boolean,
  ) {
    text = this.#text(text);
    const id = /[\s()%]/u.test(messageId)
      ? encodeSourceId(encodeURIComponent(messageId))
      : messageId;
    const origin = global
      ? `, chat ${encodeSourceId(pathId(chat.adapterId))}/${encodeSourceId(pathId(chat.chatId))}`
      : '';
    return `${text} (${new Date(time).toISOString().slice(0, 10)}, msg ${id}${origin})`;
  }
}
