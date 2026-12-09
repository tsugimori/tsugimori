import type { AssembledEntry } from '@tsugimori/context';
import type {
  AdminTaskRecord,
  TaskContextRef,
  TaskExecution,
  TaskRefs,
} from '@tsugimori/plugin-sdk';
import type { Store, TaskRecord } from '@tsugimori/storage';

import {
  authorizationBlock,
  guidelineBlock,
  guidelineFileBlock,
  messageAlbumLookup,
  messageContext,
  privateGuidelineBlock,
  replyLanguageBlocks,
} from '@tsugimori/context';
import { scheduleReplyStyle } from '@tsugimori/scheduler';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { memoryGuidance } from './memory.ts';
import {
  chatTicketGuidance,
  devTicketGuidance,
  ticketWorkGuidance,
} from './tickets.ts';

const exec = promisify(execFile);

async function git(workspace: string, args: string[]) {
  try {
    return (
      await exec('git', ['--no-replace-objects', '-C', workspace, ...args], {
        timeout: 2_000,
        maxBuffer: Infinity,
      })
    ).stdout;
  } catch {
    // A workspace may lack Git, and references may outlive Git objects.
    return;
  }
}

function sha256(content: string) {
  return createHash('sha256').update(content).digest('hex');
}

/** Keep each distinct platform guidance text once and reference it by hash. */
export function platformGuidanceRef(
  store: Pick<Store, 'saveContextBlob'>,
  content: string,
): Extract<TaskContextRef, { kind: 'platform' }> {
  const hash = sha256(content);
  store.saveContextBlob(hash, content);
  return { kind: 'platform', sha256: hash };
}

function fileState(path: string) {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stat
    ? `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
    : '-';
}

/**
 * Describes the workspace's current Git commit from files alone: the
 * repository found from the workspace upward, its HEAD, and the branch ref
 * it points to, loose or packed. A commit, checkout, or reset changes one of
 * them. Returns undefined for layouts this cannot follow, such as the
 * reftable ref format, so those read Git on every turn.
 */
function workspaceHeadKey(workspace: string): string | undefined {
  try {
    let directory = resolve(workspace);
    let dotGit: string | undefined;
    for (;;) {
      if (existsSync(join(directory, '.git'))) {
        dotGit = join(directory, '.git');
        break;
      }
      const parent = dirname(directory);
      if (parent === directory) return 'none';
      directory = parent;
    }
    let gitdir = dotGit;
    if (!statSync(dotGit).isDirectory()) {
      const link = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, 'utf8'))?.[1];
      if (!link) return;
      gitdir = isAbsolute(link) ? link : resolve(directory, link);
    }
    const commonLink = existsSync(join(gitdir, 'commondir'))
      ? readFileSync(join(gitdir, 'commondir'), 'utf8').trim()
      : undefined;
    const common = commonLink ? resolve(gitdir, commonLink) : gitdir;
    if (existsSync(join(common, 'reftable'))) return;
    const head = readFileSync(join(gitdir, 'HEAD'), 'utf8').trim();
    const ref = /^ref: (refs\/[^\s]+)$/.exec(head)?.[1];
    if (ref?.split('/').includes('..')) return;
    return JSON.stringify([
      gitdir,
      fileState(join(gitdir, 'HEAD')),
      head,
      ref ? fileState(join(common, ref)) : '',
      fileState(join(common, 'packed-refs')),
    ]);
  } catch {
    return;
  }
}

interface WorkspaceRepo {
  commit?: string;
  format?: string;
  /** Tracked rule blobs per rule path list, read once per commit. */
  trees: Map<string, Promise<Map<string, string> | undefined>>;
}

const repos = new Map<string, { key: string; repo: Promise<WorkspaceRepo> }>();

async function readRepo(
  workspace: string,
  key: string | undefined,
): Promise<WorkspaceRepo> {
  if (key === 'none') return { trees: new Map() };
  const repo = await git(workspace, [
    'rev-parse',
    'HEAD',
    '--show-object-format',
  ]);
  const [commit, format] = repo?.trim().split('\n') ?? [];
  return { commit, format, trees: new Map() };
}

/** Reads HEAD once per state of the workspace's Git files. */
function workspaceRepo(workspace: string) {
  const key = workspaceHeadKey(workspace);
  const cached = repos.get(workspace);
  if (key !== undefined && cached?.key === key) return cached.repo;
  repos.delete(workspace);
  const repo = readRepo(workspace, key);
  if (key === undefined) return repo;
  const entry = { key, repo };
  repos.set(workspace, entry);
  // An unborn branch or a failed read is not kept, so the next turn reads
  // Git again.
  void repo.then(({ commit }) => {
    if (!commit && key !== 'none' && repos.get(workspace) === entry)
      repos.delete(workspace);
  });
  return repo;
}

async function trackedBlobs(
  workspace: string,
  commit: string,
  paths: readonly string[],
) {
  const tree = await git(workspace, [
    '--literal-pathspecs',
    'ls-tree',
    '-z',
    commit,
    '--',
    ...paths,
  ]);
  if (tree === undefined) return;
  const tracked = new Map<string, string>();
  for (const entry of tree.split('\0')) {
    const tab = entry.indexOf('\t');
    const [mode, type, oid] = entry.slice(0, tab).split(' ');
    if (mode?.startsWith('100') && type === 'blob' && oid)
      tracked.set(entry.slice(tab + 1), oid);
  }
  return tracked;
}

export async function ruleReferences(
  workspace: string,
  entries: readonly AssembledEntry[],
  store: Pick<Store, 'saveContextBlob'>,
): Promise<TaskRefs['workspace']> {
  const rules = entries.filter((entry) => entry.kind === 'rule');
  const repo = await workspaceRepo(workspace);
  const { commit, format } = repo;
  let tracked = new Map<string, string>();
  if (!rules.length && !commit) return;
  if (rules.length && commit && (format === 'sha1' || format === 'sha256')) {
    const paths = rules.map(({ path }) => path);
    const key = JSON.stringify(paths);
    let blobs = repo.trees.get(key);
    if (!blobs) {
      blobs = trackedBlobs(workspace, commit, paths);
      repo.trees.set(key, blobs);
    }
    const read = await blobs;
    // A failed listing is read again on the next turn.
    if (read) tracked = read;
    else if (repo.trees.get(key) === blobs) repo.trees.delete(key);
  }
  return {
    commit,
    files: rules.map(({ path, content }) => {
      const hash = sha256(content);
      const oid =
        (format === 'sha1' || format === 'sha256') &&
        createHash(format)
          .update(`blob ${Buffer.byteLength(content)}\0`)
          .update(content)
          .digest('hex');
      if (!commit || tracked.get(path) === oid) return { path, sha256: hash };
      store.saveContextBlob(hash, content);
      return { path, sha256: hash, blob: true };
    }),
  };
}

export async function reconstructContext(
  store: Store,
  workspace: string,
  task: TaskRecord,
  { refs, input }: TaskExecution,
): Promise<AdminTaskRecord['context']> {
  const fixed = await Promise.all(
    (refs.workspace?.files ?? []).map(async (file) => {
      const commit = refs.workspace?.commit;
      const content = file.blob
        ? store.contextBlob(file.sha256)
        : commit && /^[a-f0-9]{40,64}$/.test(commit)
          ? await git(workspace, ['show', `${commit}:./${file.path}`])
          : undefined;
      return {
        kind: 'fixed' as const,
        title: file.path,
        ref: file.sha256,
        text:
          content !== undefined && sha256(content) === file.sha256
            ? guidelineFileBlock(file.path, content).content
            : undefined,
      };
    }),
  );
  const album = messageAlbumLookup(store, task);
  return refs.order.flatMap((entry): AdminTaskRecord['context'] => {
    switch (entry.kind) {
      case 'system': {
        const system = {
          authorization: {
            title: 'Authorization guidelines',
            text: authorizationBlock.content,
          },
          guidelines: {
            title: 'System guidelines',
            text: guidelineBlock.content,
          },
          memory: { title: 'Memory guidelines', text: memoryGuidance },
          'private-guidelines': {
            title: 'System guidelines',
            text: privateGuidelineBlock.content,
          },
          'reply-language-en': {
            title: 'Reply language',
            text: replyLanguageBlocks['reply-language-en'].content,
          },
          'reply-language-zh-TW': {
            title: 'Reply language',
            text: replyLanguageBlocks['reply-language-zh-TW'].content,
          },
          'schedule-style': {
            title: 'Scheduled reply style',
            text: scheduleReplyStyle,
          },
          tickets: { title: 'Ticket guidelines', text: chatTicketGuidance },
          'tickets-dev': {
            title: 'Ticket guidelines (dev mode)',
            text: devTicketGuidance,
          },
          'ticket-work': {
            title: 'Ticket work chat guidelines',
            text: ticketWorkGuidance,
          },
        };
        return [
          { kind: 'fixed', ref: refs.tsugimori.commit, ...system[entry.name] },
        ];
      }
      case 'platform': {
        const text = store.contextBlob(entry.sha256);
        return [
          {
            kind: 'fixed',
            title: 'Platform guidance',
            ref: entry.sha256,
            text:
              text !== undefined && sha256(text) === entry.sha256
                ? text
                : undefined,
          },
        ];
      }
      case 'rule': {
        const section = fixed[entry.index];
        return section ? [section] : [];
      }
      case 'skills':
        return [
          {
            kind: 'fixed',
            title: entry.scope === 'chat' ? 'Chat skills' : 'Workspace skills',
            ref: entry.scope,
            text: entry.text,
          },
        ];
      case 'history': {
        const row = store.contextMessage(task, entry.seq, entry.revision);
        return [
          {
            kind: 'history',
            title: `Message #${entry.seq}`,
            ref: String(entry.seq),
            text: row?.text,
            message: entry.message ?? (row && messageContext(row, album)),
          },
        ];
      }
      case 'summary':
        return [
          {
            kind: 'summary',
            title: 'Chat summary',
            ref: String(refs.summary?.revision ?? 'unavailable'),
            text:
              refs.summary &&
              store.getSummaryVersion(
                {
                  adapterId: task.adapterId,
                  chatId: refs.summary.chatId ?? task.chatId,
                },
                refs.summary.revision,
              ),
          },
        ];
      case 'new': {
        const block = input?.[entry.index];
        return [
          {
            kind: 'new',
            title: block ? `${block.source} · ${block.trust}` : 'New input',
            ref: String(entry.index + 1),
            text: block?.content,
            message: block?.source === 'message' ? block.message : undefined,
          },
        ];
      }
    }
  });
}
