import type { ChatRef, FileOverlap } from '@tsugimori/plugin-sdk';
import type { Tracer } from '@tsugimori/trace';
import type { Dirent } from 'node:fs';

import { chatMemoryDirectory, ToolFailure } from '@tsugimori/plugin-sdk';
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

import type { Logger } from './hooks.ts';

import { describeError } from './errors.ts';

/** Directories whose files the gateway writes for the agent under the chat lock. */
const guardedDirectories = [chatMemoryDirectory, 'rules', 'skills'];

/** Larger chat directories are not compared for overlapping agent edits. */
export const overlapFileLimit = 5_000;
const overlapPathsShown = 20;
const finishedKeptMs = 60 * 60_000;
const finishedKept = 20;

type Snapshot = Map<string, string>;

interface Tracked {
  chat: ChatRef;
  key: string;
  /** Agent files when another task began running next to this one. */
  overlap?: { files: Promise<Snapshot | undefined>; from: number };
  /**
   * The sha256 of each memory, rule and skill file as this task last saw
   * it, kept only once another task writes the file. A file without an
   * entry is as this task last saw it.
   */
  seen: Map<string, string>;
  workdir: Promise<string | undefined>;
}

interface Finished {
  changed: ReadonlySet<string>;
  from: number;
  taskId: string;
  to: number;
}

interface Dependencies {
  log: Logger;
  now(): number;
  redact(text: string): string;
  trace: Pick<Tracer, 'record'>;
}

function missing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

async function entries(directory: string): Promise<Dirent[]> {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

/** The sha256 of a regular file, or `absent` when there is none. */
async function fileHash(path: string) {
  try {
    if (!(await lstat(path)).isFile()) return 'absent';
    return createHash('sha256')
      .update(await readFile(path))
      .digest('hex');
  } catch (error) {
    if (missing(error)) return 'absent';
    throw error;
  }
}

/**
 * Size and modification time of each agent file in the chat directory,
 * leaving out dot directories and the gateway-written memory, rules and
 * skills. Returns undefined above `overlapFileLimit` files.
 */
async function agentFiles(workdir: string) {
  const files: Snapshot = new Map();
  const walk = async (directory: string): Promise<boolean> => {
    for (const entry of await entries(directory)) {
      if (entry.name.startsWith('.')) continue;
      const path = join(directory, entry.name);
      if (directory === workdir && guardedDirectories.includes(entry.name))
        continue;
      if (entry.isDirectory()) {
        if (!(await walk(path))) return false;
      } else if (entry.isFile()) {
        const info = await lstat(path).catch((error: unknown) => {
          if (!missing(error)) throw error;
        });
        if (info)
          files.set(relative(workdir, path), `${info.size}:${info.mtimeMs}`);
        if (files.size > overlapFileLimit) return false;
      }
    }
    return true;
  };
  return (await walk(workdir)) ? files : undefined;
}

/**
 * Parallel tasks of one chat may write the same files.
 *
 * Memory, rule and skill writes run under the chat lock and compare the
 * file's sha256 with the version the writing task saw when it started, last
 * read it, or last wrote it. A file that another task changed in between
 * fails the write, so the agent reads it again instead of overwriting the
 * other change. Memory saves that only append a bullet are not compared.
 *
 * Nothing is hashed when a task starts. Until another task writes a file, a
 * task's view of it is the current file; just before such a write, under the
 * same lock, the file's current hash becomes the baseline of every other
 * running task that has not kept one. A task that runs alone hashes nothing.
 *
 * Agent files are not locked. When a task starts next to another, both
 * record the chat's files, and the new task's agent starts only once they
 * are recorded; when each ends, files that changed during both
 * tasks' overlapping runs are recorded as possible overlaps in the trace,
 * the log and the task result.
 */
export class ParallelWrites {
  readonly #deps: Dependencies;
  readonly #tasks = new Map<string, Tracked>();
  readonly #finished = new Map<string, Finished[]>();

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  #warn(event: string, taskId: string, error: unknown) {
    this.#deps.log({
      level: 'warn',
      event,
      taskId,
      error: describeError(error, this.#deps.redact),
    });
  }

  /** Starts tracking a task; `concurrent` lists the tasks already running in its chat. */
  start(
    taskId: string,
    chat: ChatRef,
    workdir: Promise<string>,
    concurrent: readonly string[],
  ) {
    // Write tools address files through the resolved workspace path.
    const resolved = workdir
      .then((path) => realpath(path))
      .catch((error: unknown) => {
        this.#warn('task.write_baseline_failed', taskId, error);
        return undefined;
      });
    const tracked: Tracked = {
      chat,
      key: JSON.stringify([chat.adapterId, chat.chatId]),
      seen: new Map(),
      workdir: resolved,
    };
    this.#tasks.set(taskId, tracked);
    if (!concurrent.length) return;
    const overlap = {
      from: this.#deps.now(),
      files: resolved
        .then((path) => (path ? agentFiles(path) : undefined))
        .catch((error: unknown) => {
          this.#warn('task.overlap_snapshot_failed', taskId, error);
          return undefined;
        }),
    };
    tracked.overlap = overlap;
    for (const id of concurrent) {
      const other = this.#tasks.get(id);
      if (other && !other.overlap) other.overlap = overlap;
    }
  }

  /**
   * Resolves once the files of the task's overlap check are recorded, at
   * once for a task that started alone. The task's agent waits for it, so
   * the record cannot already hold the agent's own edits. Never rejects.
   */
  async baseline(taskId: string) {
    await this.#tasks.get(taskId)?.overlap?.files;
  }

  /**
   * Checks a memory, rule or skill write by a running task just before it
   * writes. The caller holds the chat lock. Other running tasks of the chat
   * keep the current version as the one they saw. With `compare`, throws
   * when another task changed the file since this task saw it, and then
   * counts the current version as seen so a retry after reading it again
   * succeeds.
   */
  async check(taskId: string, path: string, compare = true) {
    const tracked = this.#tasks.get(taskId);
    const name = tracked && (await this.#name(tracked, path));
    if (!tracked || !name) return;
    const others = [...this.#tasks.values()].filter(
      (other) =>
        other !== tracked && other.key === tracked.key && !other.seen.has(name),
    );
    const seen = compare ? tracked.seen.get(name) : undefined;
    if (!others.length && seen === undefined) return;
    const current = await fileHash(path);
    for (const other of others) other.seen.set(name, current);
    if (seen === undefined || seen === current) return;
    tracked.seen.delete(name);
    this.#deps.trace.record(
      'task.write_conflict',
      { ...tracked.chat, taskId, path: name },
      0,
      'error',
    );
    throw new ToolFailure(
      `${name} was changed by another task in this chat after this task read it. Read the current version and apply your change to it.`,
    );
  }

  /**
   * Counts the current version as seen by the task, after it wrote the
   * file under the chat lock or before it reads the file. A write by
   * another task between this call and the read fails this task's next
   * write, which may be needless but never loses a change. Agent connectors
   * call this for reads with the agent's own tools. Never rejects.
   */
  async saw(taskId: string, path: string) {
    const tracked = this.#tasks.get(taskId);
    if (!tracked) return;
    // Write tools address files through the resolved workspace path.
    let resolved = path;
    try {
      resolved = await realpath(path);
    } catch (error) {
      if (!missing(error)) {
        this.#warn('task.read_baseline_failed', taskId, error);
        return;
      }
    }
    const name = await this.#name(tracked, resolved);
    if (name) tracked.seen.delete(name);
  }

  /** The path inside the task's chat directory, if it is there. */
  async #name(tracked: Tracked, path: string) {
    const workdir = await tracked.workdir;
    if (!workdir) return;
    const name = relative(workdir, path);
    if (
      name &&
      name !== '..' &&
      !name.startsWith('..' + sep) &&
      !isAbsolute(name)
    )
      return name;
  }

  /**
   * Stops tracking a task and returns the agent files it may have edited
   * together with another task, which are also traced and logged. Returns
   * nothing for a task that is not tracked, so a second call is harmless.
   */
  async finish(taskId: string): Promise<FileOverlap[]> {
    const tracked = this.#tasks.get(taskId);
    this.#tasks.delete(taskId);
    if (!tracked?.overlap) return [];
    const overlaps: FileOverlap[] = [];
    try {
      const before = await tracked.overlap.files;
      const workdir = await tracked.workdir;
      if (!workdir) return [];
      const after = await agentFiles(workdir);
      const to = this.#deps.now();
      if (!before || !after) {
        this.#deps.trace.record('task.file_overlap_unchecked', {
          ...tracked.chat,
          taskId,
          limit: overlapFileLimit,
        });
        return [];
      }
      const changed = new Set<string>();
      for (const [name, stamp] of after)
        if (before.get(name) !== stamp) changed.add(name);
      for (const name of before.keys()) if (!after.has(name)) changed.add(name);
      const finished = (this.#finished.get(tracked.key) ?? []).filter(
        (entry) => entry.to > to - finishedKeptMs,
      );
      const from = tracked.overlap.from;
      for (const other of finished) {
        if (other.from >= to || from >= other.to) continue;
        const both = [...changed]
          .filter((name) => other.changed.has(name))
          .sort();
        if (!both.length) continue;
        const paths = both.slice(0, overlapPathsShown);
        overlaps.push({ otherTaskId: other.taskId, count: both.length, paths });
        this.#deps.trace.record(
          'task.file_overlap',
          {
            ...tracked.chat,
            taskId,
            otherTaskId: other.taskId,
            count: both.length,
            paths: paths.join('\n'),
          },
          0,
          'error',
        );
        this.#deps.log({
          level: 'warn',
          event: 'task.file_overlap',
          ...tracked.chat,
          taskId,
          target: other.taskId,
          reason: paths.join(', '),
        });
      }
      finished.push({ taskId, from, to, changed });
      this.#finished.set(tracked.key, finished.slice(-finishedKept));
    } catch (error) {
      this.#warn('task.overlap_check_failed', taskId, error);
    }
    return overlaps;
  }
}
