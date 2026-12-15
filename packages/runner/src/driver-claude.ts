import type {
  GitIdentity,
  RunnerDispatch,
  RunnerError,
  RunnerJobActivity,
  RunnerJobEvent,
  RunnerJobResultMessage,
  RunnerJobState,
  RunnerQueuedReason,
} from '@tsugimori/core/runner-protocol';

import { coAuthorMissing } from '@tsugimori/core/runner-protocol';
import { randomUUID } from 'node:crypto';
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import type { Backend } from './backends.ts';
import type { JobIdentity } from './commit-identity.ts';
import type { GitContext, GitRemote } from './git.ts';
import type { JobMcpDelivery, JobMcpRecord } from './job-mcp.ts';

import { shellQuote } from './backends.ts';
import { claudeAiLogin } from './claude-auth.ts';
import {
  CommitIdentityError,
  resolveJobIdentity,
  writeJobHooks,
} from './commit-identity.ts';
import {
  addWorktree,
  checksRef,
  collectResult,
  commitsWithoutCoAuthor,
  fetchMirror,
  pushCheckNotes,
  remoteContains,
  removeWorktree,
} from './git.ts';
import {
  stopLimits,
  stopPaths,
  supplementFile,
  supplementPaths,
  type SupplementTaken,
  takeSupplements,
} from './lead-hook.ts';
import { errorDetail } from './redact.ts';
import { leadRules } from './rules.ts';

/**
 * Claude Code settings for every lead turn of the job in `dir` (`--settings`,
 * which also covers its subagents). No Claude attribution in commit messages
 * or pull request descriptions, since the work is delivered as the owner's.
 * A `PreToolUse` hook refuses every tool call while the job's `pause` file
 * exists (exit status 2 blocks the call and hands stderr to the agent), so a
 * paused lead stops at its next tool call and ends its turn. A
 * `PostToolUse` hook hands the lead the job's waiting supplements at the end
 * of its next own tool call (`lead-hook`); while none waits it only runs the
 * shell's `test` and `cat`. A `Stop` hook marks the end of each round and
 * hands a lead that waits for its own background work a supplement that
 * arrives meanwhile (`leadStopWait`); its timeout only bounds a hook the
 * runner lost track of, since the job's own limit ends the job. Every hook
 * reads its whole input: Claude Code writes the hook's JSON to its stdin and
 * counts a hook that exits before taking all of it as failed (EPIPE, status
 * 1), which would drop the pause's refusal or a supplement's handover.
 * Passed inline, so a job that was already running picks them up on its
 * next turn.
 */
export function leadSettings(dir: string, hook: string) {
  const pause = shellQuote(join(dir, 'pause'));
  const pending = shellQuote(join(dir, supplementPaths.pending));
  return {
    attribution: { commit: '', pr: '', sessionUrl: false },
    hooks: {
      PreToolUse: [
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command: `cat >/dev/null; test ! -e ${pause} || { cat ${pause}; echo; echo ${shellQuote(pauseInstruction)}; exit 2; } >&2`,
            },
          ],
        },
      ],
      PostToolUse: [
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command: `set -- ${pending}/*.md; test -e "$1" || exec cat >/dev/null; exec node ${shellQuote(hook)} ${shellQuote(dir)}`,
            },
          ],
        },
      ],
      Stop: [
        {
          hooks: [
            {
              type: 'command',
              command: `exec node ${shellQuote(hook)} ${shellQuote(dir)} --stop`,
              timeout: 86_400,
            },
          ],
        },
      ],
    },
  };
}

/** The lead hook helper next to the job's MCP helper (`job-mcp.(ts|js)`). */
export function leadHookPath(mcpHelper: string) {
  return join(
    dirname(mcpHelper),
    basename(mcpHelper).replace(/^job-mcp/u, 'lead-hook'),
  );
}

/**
 * What the lead reads before a supplement's text, so it knows what to do
 * with it also in a job whose rules predate supplements.
 */
export const supplementHeader =
  '[Supplement from Tsugimori, sent while you work; not an answer to a question of yours] Adjust your work to it in this session: stop or redirect subagents whose work it changes, decide what of the work so far to keep, change or undo, report in one `progress` line what you received and how you adjust, and cover it in your final report. The supplement:';

/** Follows the pause reason in what the hook tells a paused lead. */
export const pauseInstruction =
  'This job is paused until the owner’s agent answers. End your turn now without further tool calls: say briefly where you stopped. Your work, branch and working tree are kept, nothing is pushed, and the job resumes with that answer.';

/**
 * What the lead is doing, read from its stream for `activity`. Kept in
 * `meta.json`, so a restarted runner continues the stall it was timing.
 */
export interface LeadActivity {
  /** When the lead's last output came: the line's own time, else when read. */
  at: number;
  /**
   * Background tasks still running, from `background_tasks_changed`: the
   * shell command that started one, else the task's description.
   */
  background: { at: number; id: string; text: string }[];
  /** Tool calls without a result yet, oldest first. */
  calls: { at: number; id: string; name: string; text: string }[];
  /** Counts outputs and turn starts; the current value names the stall. */
  count: number;
  /** When the lead's own last assistant line came. */
  leadAt?: number;
  /**
   * The lead's own background tasks still running (not those of its
   * subagents), by task id: their end notice starts its next round.
   */
  ownTasks?: string[];
  /**
   * The lead's subagents still running, oldest first: started by a
   * `local_agent` `task_started`, followed by the lines whose
   * `parent_tool_use_id` is the call that started them, and dropped when the
   * task ends.
   */
  subagents?: Subagent[];
  /**
   * The shell command each background task runs, by task id: `task_started`
   * names the `Bash` call that started it. Without one (such as a call read
   * before a restart of a runner without this field) the description shows.
   */
  taskCommands?: Record<string, string>;
  /**
   * The lead ended its round, by the turn's result or its `Stop` hook, and
   * has had no new output since. The CLI holds a round's result back while
   * background tasks run, so the hook is what shows the end then.
   */
  turnEnded: boolean;
  /** When the next round the lead scheduled itself (`ScheduleWakeup`) runs. */
  wakeAt?: number;
  /**
   * The end notice of one of `ownTasks` came after the lead's last output,
   * so the CLI starts its next round once its `Stop` hook lets go.
   */
  woken?: true;
}

/** A running subagent of the lead, as `LeadActivity.subagents` follows it. */
export interface Subagent {
  /** When its last line came. */
  at: number;
  /** It runs in the background, so the lead's call returns before it ends. */
  background: boolean;
  /** Its own tool calls without a result yet, oldest first. */
  calls: { id: string; text: string }[];
  /** The lead's tool call that started it, which its lines name as parent. */
  id: string;
  /** The last line of its latest text or tool result. */
  output?: string;
  /** The CLI's task id, which `task_updated` names it by. */
  taskId: string;
  /** The description the lead gave it. */
  title: string;
}

/** `jobs/<jobId>/meta.json`: everything needed to re-attach after a restart. */
export interface JobMeta {
  activity?: LeadActivity;
  /** The CLI's last reported `apiKeySource`, as sent with `job.session`. */
  apiKeySource?: string;
  baseSha: null | string;
  /** The lead's last `delivery` report. */
  delivery?: JobMcpDelivery;
  dispatch: Omit<RunnerDispatch, 'requestId' | 'type'>;
  /**
   * The results of this turn's earlier rounds, oldest first: a background
   * task's notice or a scheduled wake-up starts another round in the same
   * process, whose result becomes `turnResult`. A round is dropped once the
   * newer ones alone fill the report (`driverLimits.summaryBytes`).
   */
  earlierRounds?: { round: number; text: string }[];
  /** What the runner's last successful fetch of the repository used. */
  fetchUrl?: GitRemote['fetchUrl'];
  finishedAt?: number;
  /** Who the job commits as, resolved when it starts (`resolveJobIdentity`). */
  identity?: JobIdentity;
  lastText: string;
  mcpOffset: number;
  mirror?: string;
  offset: number;
  /** Once the agent used `progress`, commentary no longer becomes progress. */
  ownProgress: boolean;
  /**
   * Why the gateway paused the job (`job.pause`), until the reply that
   * resumes it. Also in the job's `pause` file, which the lead's tool hook
   * checks.
   */
  pause?: string;
  question?: { options?: string[]; questionId: string; text: string };
  /**
   * Set while a turn that tries again after a usage limit has not shown yet
   * whether the limit still holds: the job stays `waiting_quota` for the
   * gateway until the turn gets through (`#quotaPassed`).
   */
  quotaProbe?: true;
  /** When a job waiting for a usage limit next tries to resume its turn. */
  quotaRetryAt?: number;
  rateLimitResetAt?: number;
  reason?: RunnerQueuedReason;
  sessionId: null | string;
  slot: number;
  /** When the runner started the job; its own commits are from then on. */
  startedAt?: number;
  state: RunnerJobState;
  /** How far `supplements.jsonl` has been read. */
  supplementOffset?: number;
  /**
   * Supplements the runner accepted and has not reported as delivered yet,
   * by ID, with when it accepted each.
   */
  supplements?: Record<string, number>;
  tree?: string;
  turn: number;
  /** The last assistant text and the turn result, for the summary. */
  turnResult?: { isError: boolean; text: string };
}

export interface DriverDeps {
  backend: Backend;
  /** `CLAUDE_CONFIG_DIR` inside the job, when the home is shared. */
  claudeConfigDir?: string;
  emit(event: DistributiveOmit<RunnerJobEvent, 'seq'>): Promise<void>;
  env: Record<string, string>;
  /** The runner's own git identity (`runner.json` `git`), read at each start. */
  frameworkIdentity(): GitIdentity;
  git: GitContext;
  /** The machine's global git identity (`readHostIdentity`). */
  hostIdentity(): Promise<GitIdentity>;
  jobsDir: string;
  /**
   * Variables for this job's lead that live in the runner's memory only,
   * such as the job's `GH_TOKEN`; never written to `meta.json`.
   */
  jobSecrets(jobId: string): Record<string, string>;
  /**
   * The lead's git environment for the job's repository (`gitEnv`), with
   * `config` added to its command-line configuration.
   */
  leadGitEnv(
    remote: GitRemote | null,
    config?: [string, string][],
  ): Record<string, string>;
  log(
    level: 'error' | 'info' | 'warn',
    event: string,
    fields: Record<string, unknown>,
  ): void;
  /** Absolute path of `job-mcp.(ts|js)`, mounted at the same path in containers. */
  mcpHelper: string;
  model: null | string;
  now?: () => number;
  /** Called after a job reached a final state and was cleaned up. */
  onFinal(jobId: string): void;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

export const driverLimits = {
  progressIntervalMs: 3_000,
  commentaryChars: 160,
  summaryBytes: 16 * 1024,
  testTailBytes: 8 * 1024,
  killGraceMs: 15_000,
  /** How often a stopping agent's process group is checked within the grace. */
  killCheckMs: 500,
  quotaResumeDelayMs: 60_000,
  /**
   * How often a job waiting for a usage limit tries to resume before the
   * reported reset: limits can reset early, and a request the limit rejects
   * uses no quota.
   */
  quotaProbeMs: 15 * 60_000,
  /** When a usage limit gives no reset time, try again after this long. */
  quotaFallbackMs: 30 * 60_000,
  /** How long without output before checking that the agent still lives. */
  livenessAfterMs: 60_000,
  /** Characters of a command's first line kept in `meta.activity`. */
  activityTextChars: 1_000,
  /** Open tool calls kept in `meta.activity`; older ones are dropped. */
  activityCalls: 50,
  /** Running subagents kept in `meta.activity`; older ones are dropped. */
  activitySubagents: 20,
};

/**
 * What a job reports as its activity; `background` marks a command that is a
 * background task, which the loop clips to `runnerBackgroundCommandChars`
 * before it sends the rest.
 */
export type JobActivity = Omit<RunnerJobActivity, 'command'> & {
  command?: NonNullable<RunnerJobActivity['command']> & {
    background?: boolean;
  };
};

/**
 * Drops leading `cd <dir> &&` steps, so a clipped command still shows what
 * runs: `cd /x && timeout 1500 corepack pnpm check` → `timeout 1500 …`.
 */
export function withoutCd(command: string) {
  return command.replace(
    /^(?:\s*cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*&&)+\s*/u,
    '',
  );
}

export const resumePrompt = 'Continue where you stopped.';

const finalStates = new Set<RunnerJobState>([
  'cancelled',
  'done',
  'failed',
  'timed_out',
]);

export function isFinalState(state: RunnerJobState) {
  return finalStates.has(state);
}

/** The time a stream line carries (`timestamp`), never later than `now`. */
function lineTime(line: Record<string, unknown>, now: number) {
  const at =
    typeof line.timestamp === 'string' ? Date.parse(line.timestamp) : NaN;
  return Number.isFinite(at) ? Math.min(at, now) : now;
}

type ContentBlock = {
  id?: unknown;
  input?: unknown;
  name?: unknown;
  tool_use_id?: unknown;
  type?: unknown;
};

function contentBlocks(line: Record<string, unknown>): ContentBlock[] {
  const content = (line.message as { content?: unknown } | undefined)?.content;
  return Array.isArray(content)
    ? content.filter(
        (block): block is ContentBlock =>
          typeof block === 'object' && block !== null,
      )
    : [];
}

function firstLine(text: string, max: number) {
  const line = text.trim().split('\n')[0]?.trim() ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The last non-empty line of `text`, clipped to `max` characters. */
function lastLine(text: string, max: number) {
  const line =
    text
      .split('\n')
      .map((part) => part.trim())
      .findLast(Boolean) ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** A tool result's text: a string, or the text parts of a content list. */
function resultText(content: unknown) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part: { text?: unknown; type?: unknown }) =>
      part?.type === 'text' && typeof part.text === 'string' ? part.text : '',
    )
    .join('\n');
}

/** The `task_updated` statuses that end a task. */
const endedTaskStatuses = new Set(['completed', 'failed', 'killed', 'stopped']);

function tailBytes(text: string, bytes: number) {
  const buffer = Buffer.from(text, 'utf8');
  return buffer.length <= bytes
    ? text
    : buffer
        .subarray(buffer.length - bytes)
        .toString('utf8')
        .replace(/^�+/, '');
}

function headBytes(text: string, bytes: number) {
  const buffer = Buffer.from(text, 'utf8');
  return buffer.length <= bytes
    ? text
    : buffer.subarray(0, bytes).toString('utf8').replace(/�+$/, '');
}

/**
 * The job's report: the latest round's result alone, or after several rounds
 * in the turn every round's result, the latest first, each under a heading.
 */
export function jobReport(
  latest: string,
  earlier: { round: number; text: string }[] = [],
) {
  if (!earlier.length) return latest;
  const last = earlier.at(-1)!.round + 1;
  return [
    `--- Round ${last} (latest) ---`,
    latest,
    ...earlier
      .toReversed()
      .flatMap(({ round, text }) => ['', `--- Round ${round} ---`, text]),
  ].join('\n');
}

/** The text under the last "Tests" heading of the final message, if any. */
export function testTail(summary: string) {
  const match = /^(?:#{1,6}\s*Tests?\b.*|\*\*Tests?\*\*.*|Tests?:.*)$/gim;
  let start = -1;
  for (const found of summary.matchAll(match)) start = found.index;
  if (start < 0) return '';
  const rest = summary.slice(start).split('\n').slice(1);
  const end = rest.findIndex((line) => /^#{1,6}\s/.test(line));
  return tailBytes(
    (end < 0 ? rest : rest.slice(0, end)).join('\n').trim(),
    driverLimits.testTailBytes,
  );
}

/** Whether a `rate_limit_event` stream line reports the limit as allowed. */
function quotaAllowed(line: Record<string, unknown>) {
  const status = (line.rate_limit_info as { status?: unknown } | undefined)
    ?.status;
  return status === 'allowed' || status === 'allowed_warning';
}

/** Reads the reset time (ms) from a `rate_limit_event` stream line. */
function rateLimitReset(line: Record<string, unknown>) {
  const info = line.rate_limit_info as
    | { overageResetsAt?: unknown; resetsAt?: unknown; status?: unknown }
    | undefined;
  if (info?.status !== 'rejected') return;
  const value = typeof info.resetsAt === 'number' ? info.resetsAt : undefined;
  if (value === undefined || !Number.isFinite(value)) return 0;
  return value < 1e12 ? value * 1000 : value;
}

/**
 * Drives one Claude Code job: each turn runs detached (`setsid`) inside the
 * container or on the host, so runner restarts and updates do not kill it.
 * The runner follows `agent.jsonl` and `mcp.jsonl` from stored offsets.
 */
/**
 * The branch a lead reported, as a short name: leads also report it as
 * `refs/heads/<branch>` or `origin/<branch>`, and the remote check looks for
 * `origin/<branch>`.
 */
function branchName(ref: string | undefined) {
  return (
    ref?.replace(/^(?:refs\/heads\/|refs\/remotes\/origin\/|origin\/)/u, '') ||
    null
  );
}

export class ClaudeJob {
  readonly id: string;
  meta: JobMeta;
  readonly #deps: DriverDeps;
  readonly #dir: string;
  #backend: Backend & { remove?: () => Promise<void> };
  #pendingProgress?: string;
  #lastProgressAt = 0;
  /** The latest `meta.json` write; writes run one after another. */
  #saving: Promise<void> = Promise.resolve();
  #lastOutputAt: number;
  /**
   * When this runner last wrote `lead-waits`, null once it removed it, and
   * undefined before either (a runner before a restart may have left one).
   */
  #leadWaitsAt?: null | number;
  /** Subagents the stream showed stopped before they finished, to report. */
  #stoppedSubagents: { reason: string; task: string }[] = [];
  #busy = false;
  #starting = false;

  constructor(deps: DriverDeps, meta: JobMeta) {
    this.#deps = deps;
    this.meta = meta;
    this.id = meta.dispatch.jobId;
    this.#dir = join(deps.jobsDir, this.id);
    this.#backend = deps.backend;
    this.#lastOutputAt = this.#now();
  }

  #now() {
    return (this.#deps.now ?? Date.now)();
  }

  get dir() {
    return this.#dir;
  }

  /**
   * The lead's `TMPDIR`, where the agent runs (inside the container). Outside
   * the worktree, so a project's linters and formatters never see caches that
   * tools write there, and short, so Unix socket paths under it fit.
   */
  get #tmp() {
    return `/tmp/tsugimori-${this.id.slice(0, 8)}`;
  }

  /**
   * Where the job's lead runs: its own container once an isolated job has
   * one, otherwise the runner's backend.
   */
  get backend(): Backend {
    return this.#backend;
  }

  /** Whether the runner is preparing, collecting or pushing for this job. */
  get busy() {
    return this.#busy;
  }

  static newMeta(dispatch: RunnerDispatch, slot: number): JobMeta {
    const rest: Partial<RunnerDispatch> = { ...dispatch };
    delete rest.requestId;
    delete rest.type;
    // Kept in the runner's memory only (`DriverDeps.jobSecrets`).
    delete rest.ghToken;
    return {
      dispatch: rest as JobMeta['dispatch'],
      state: 'queued',
      sessionId: dispatch.continue?.sessionId ?? null,
      baseSha: null,
      slot,
      turn: 0,
      offset: 0,
      mcpOffset: 0,
      ownProgress: false,
      lastText: '',
    };
  }

  static async load(deps: DriverDeps, jobId: string) {
    const meta = JSON.parse(
      await readFile(join(deps.jobsDir, jobId, 'meta.json'), 'utf8'),
    ) as JobMeta;
    const job = new ClaudeJob(deps, meta);
    if (meta.dispatch.isolated && !isFinalState(meta.state))
      job.#backend = await deps.backend.isolate(jobId, () => job.turnRuns);
    return job;
  }

  /**
   * Writes `meta.json` through one temporary file. Calls that overlap, such
   * as two loop passes queueing the same job, wait for each other, so no
   * write renames the temporary file away from another.
   */
  save() {
    const write = this.#saving.then(async () => {
      await mkdir(this.#dir, { recursive: true, mode: 0o700 });
      const file = join(this.#dir, 'meta.json');
      await writeFile(`${file}.tmp`, JSON.stringify(this.meta, null, 2), {
        mode: 0o600,
      });
      await rename(`${file}.tmp`, file);
    });
    this.#saving = write.catch(() => {});
    return write;
  }

  /** Records why the job waits on the runner (resources, login, update). */
  async queue(reason: RunnerQueuedReason) {
    const same =
      this.meta.state === 'queued' &&
      this.meta.reason?.code === reason.code &&
      this.meta.reason.detail === reason.detail;
    this.meta.reason = reason;
    await this.save();
    if (!same)
      await this.#deps.emit({ type: 'job.queued', jobId: this.id, reason });
  }

  /** Prepares the worktree and starts the first turn. */
  async start() {
    // The loop offers every queued job again whenever capacity changes, and
    // the job stays queued until its worktree is ready: one start at a time.
    if (this.meta.state !== 'queued' || this.#starting) return;
    this.#starting = true;
    this.#busy = true;
    try {
      const { dispatch } = this.meta;
      this.meta.startedAt = this.#now();
      this.meta.identity = await this.#identity();
      if (dispatch.isolated && !this.#backend.remove)
        this.#backend = await this.#deps.backend.isolate(
          this.id,
          () => this.turnRuns,
        );
      await this.#backend.ensure();
      if (dispatch.repo === null) {
        // A query without a repository works in an empty directory.
        const tree = join(this.#deps.git.paths.trees, this.id);
        await mkdir(tree, { recursive: true });
        Object.assign(this.meta, { tree, state: 'running' as const });
      } else {
        const { mirror, remote } = await fetchMirror(
          this.#deps.git,
          dispatch.repo,
        );
        this.meta.fetchUrl = remote.fetchUrl;
        const { baseSha, tree } = await addWorktree(this.#deps.git, {
          base: dispatch.base,
          branch: dispatch.branch,
          jobId: this.id,
          mirror,
          ...(dispatch.continue && {
            continueBranch: dispatch.continue.branch,
          }),
        });
        Object.assign(this.meta, {
          mirror,
          tree,
          baseSha,
          state: 'running' as const,
        });
      }
      delete this.meta.reason;
      await this.#writeJobFiles();
      await this.save();
      await this.#deps.emit({
        type: 'job.started',
        jobId: this.id,
        branch: dispatch.branch,
        baseSha: this.meta.baseSha,
        sessionId: this.meta.sessionId,
      });
      await this.#startTurn(dispatch.prompt);
    } catch (error) {
      if (error instanceof CommitIdentityError)
        await this.#fail('commit_identity', error.message, error);
      else
        await this.#fail(
          'prepare_failed',
          'Could not prepare the job workspace',
          error,
        );
    } finally {
      this.#busy = false;
      this.#starting = false;
    }
  }

  /**
   * Who the job commits as. A query commits nothing it delivers, so the
   * project's commit identity does not apply to it.
   */
  async #identity(): Promise<JobIdentity> {
    const { dispatch } = this.meta;
    const framework = this.#deps.frameworkIdentity();
    if (dispatch.query || dispatch.branch === null)
      return { author: framework };
    return resolveJobIdentity({
      framework,
      host: await this.#deps.hostIdentity(),
      option: dispatch.commitIdentity ?? null,
    });
  }

  /** Whether a turn of this job runs (its agent process may be alive). */
  get turnRuns() {
    return this.meta.state === 'running' || this.meta.quotaProbe === true;
  }

  get #hooks() {
    return join(this.#dir, 'hooks');
  }

  async #writeJobFiles() {
    const { dispatch } = this.meta;
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    if (this.meta.identity?.coAuthor) await writeJobHooks(this.#hooks);
    const artifacts = claudeAiLogin(this.#deps.env);
    if (!artifacts)
      this.#deps.log('info', 'runner.artifact_unavailable', {
        jobId: this.id,
        reason: 'not_claude_ai_login',
      });
    await writeFile(
      join(this.#dir, 'rules.md'),
      leadRules({ ...dispatch, artifacts }),
    );
  }

  /**
   * Points the job's MCP server at this runner's helper before each turn, so
   * a job that outlived an update uses the revision that now runs.
   */
  async #writeMcpConfig() {
    await writeFile(
      join(this.#dir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          tsugimori: {
            command: 'node',
            args: [this.#deps.mcpHelper],
            env: { TSUGIMORI_JOB_DIR: this.#dir },
          },
        },
      }),
    );
  }

  #env(): Record<string, string> {
    const { fetchUrl = 'given', dispatch } = this.meta;
    const { author, coAuthor } = this.meta.identity ?? {
      author: this.#deps.frameworkIdentity(),
    };
    return {
      ...this.#deps.env,
      ...this.#deps.jobSecrets(this.id),
      // The hooks add the co-author and check it before a push; git takes
      // `core.hooksPath` from the command line over the repository's own.
      ...this.#deps.leadGitEnv(
        dispatch.repo === null ? null : { fetchUrl, repo: dispatch.repo },
        coAuthor ? [['core.hooksPath', this.#hooks]] : [],
      ),
      GIT_AUTHOR_NAME: author.name,
      GIT_AUTHOR_EMAIL: author.email,
      GIT_COMMITTER_NAME: author.name,
      GIT_COMMITTER_EMAIL: author.email,
      ...(coAuthor && {
        TSUGIMORI_CO_AUTHOR: `${coAuthor.name} <${coAuthor.email}>`,
        TSUGIMORI_BASE_REF: `refs/remotes/origin/${dispatch.base}`,
      }),
      TSUGIMORI_JOB_DIR: this.#dir,
      // `claude -p` stops background tasks 10 minutes after the lead's last
      // round by default; the lead waits for its subagents as long as the
      // job's own limit allows, and their results start its next round.
      CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: '0',
      // `claude -p` leaves Claude Design artifacts off unless asked; the lead
      // publishes one only when its job asks for a design.
      CLAUDE_CODE_ARTIFACT: '1',
      TMPDIR: this.#tmp,
      PORT_BASE: String(20_000 + this.meta.slot * 100),
      npm_config_store_dir: '/root/.local/share/pnpm/store',
      ...(this.#deps.claudeConfigDir && {
        CLAUDE_CONFIG_DIR: this.#deps.claudeConfigDir,
      }),
    };
  }

  /** Hands files the agent wrote back to the runner's user (rootful Docker). */
  async #reclaim() {
    // Host keys the lead recorded stay readable for the runner's own fetch.
    const paths = [
      this.#dir,
      this.meta.tree,
      this.meta.mirror,
      this.#deps.git.paths.hosts,
    ].filter((path): path is string => path !== undefined);
    await this.#backend.restoreOwnership(paths).catch((error: unknown) =>
      this.#deps.log('error', 'runner.chown_failed', {
        jobId: this.id,
        detail: errorDetail(error),
      }),
    );
  }

  /**
   * Starts the next turn with `prompt` and every supplement still waiting.
   * `keepRounds` keeps the ended turn's result for the report, for a turn
   * that only hands over supplements.
   */
  async #startTurn(prompt: string, { keepRounds = false } = {}) {
    // Later turns see the current base, so the lead can rebase onto it.
    if (this.meta.turn > 0) await this.#reclaim();
    if (this.meta.turn > 0 && this.meta.mirror && this.meta.dispatch.repo)
      await fetchMirror(this.#deps.git, this.meta.dispatch.repo).then(
        ({ remote }) => {
          this.meta.fetchUrl = remote.fetchUrl;
        },
        (error: unknown) =>
          this.#deps.log('warn', 'runner.fetch_failed', {
            jobId: this.id,
            detail: errorDetail(error),
          }),
      );
    this.meta.turn += 1;
    delete this.meta.question;
    if (keepRounds && this.meta.turnResult)
      this.#keepRound(this.meta.turnResult.text);
    else delete this.meta.earlierRounds;
    delete this.meta.turnResult;
    delete this.meta.rateLimitResetAt;
    const turn = this.meta.turn;
    await this.#writeMcpConfig();
    const promptFile = join(this.#dir, `turn-${turn}.md`);
    const supplements = takeSupplements(this.#dir, () => this.#now());
    await writeFile(
      promptFile,
      [prompt, ...supplements].filter(Boolean).join('\n\n'),
    );
    await rm(join(this.#dir, `exit-${turn}`), { force: true });
    await this.#leadWaits(false);
    await rm(join(this.#dir, stopPaths.stopped), { force: true });
    const dir = shellQuote(this.#dir);
    const model = this.meta.dispatch.agent.model ?? this.#deps.model;
    const args = [
      'claude',
      '-p',
      '--output-format stream-json',
      '--verbose',
      '--dangerously-skip-permissions',
      `--append-system-prompt "$(cat ${dir}/rules.md)"`,
      `--mcp-config ${dir}/mcp.json`,
      `--settings ${shellQuote(JSON.stringify(leadSettings(this.#dir, leadHookPath(this.#deps.mcpHelper))))}`,
      ...(model ? [`--model ${shellQuote(model)}`] : []),
      ...(this.meta.sessionId
        ? [`--resume ${shellQuote(this.meta.sessionId)}`]
        : []),
    ].join(' ');
    const script = [
      `mkdir -p ${shellQuote(this.#tmp)}`,
      `echo $$ > ${dir}/pid`,
      `${args} < ${shellQuote(promptFile)} >> ${dir}/agent.jsonl 2>> ${dir}/agent.err`,
      `echo $? > ${dir}/exit-${turn}.tmp`,
      `mv ${dir}/exit-${turn}.tmp ${dir}/exit-${turn}`,
    ].join('\n');
    this.#lastOutputAt = this.#now();
    // A new turn is a new process: nothing of the last one still runs.
    this.meta.activity = {
      at: this.#now(),
      background: [],
      calls: [],
      count: (this.meta.activity?.count ?? 0) + 1,
      turnEnded: false,
    };
    await this.save();
    await this.#backend.execDetached(script, {
      cwd: this.meta.tree,
      env: this.#env(),
    });
    this.#deps.log('info', 'runner.job_turn', { jobId: this.id, turn });
  }

  async #readNew(file: string, offset: number) {
    let handle;
    try {
      handle = await open(join(this.#dir, file), 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return { lines: [], offset };
      throw error;
    }
    try {
      const { size } = await handle.stat();
      if (size <= offset) return { lines: [], offset };
      const buffer = Buffer.alloc(size - offset);
      await handle.read(buffer, 0, buffer.length, offset);
      const end = buffer.lastIndexOf(0x0a);
      if (end < 0) return { lines: [], offset };
      return {
        lines: buffer
          .subarray(0, end)
          .toString('utf8')
          .split('\n')
          .filter(Boolean),
        offset: offset + end + 1,
      };
    } finally {
      await handle.close();
    }
  }

  #progress(text: string) {
    this.#pendingProgress = text;
  }

  async #flushProgress(force = false) {
    if (!this.#pendingProgress) return;
    const now = this.#now();
    if (!force && now - this.#lastProgressAt < driverLimits.progressIntervalMs)
      return;
    const text = this.#pendingProgress;
    this.#pendingProgress = undefined;
    this.#lastProgressAt = now;
    await this.#deps.emit({
      type: 'job.progress',
      jobId: this.id,
      text,
      at: now,
    });
  }

  async #readStream() {
    const agent = await this.#readNew('agent.jsonl', this.meta.offset);
    for (const raw of agent.lines) {
      let line: Record<string, unknown>;
      try {
        line = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        continue;
      }
      // Every line shows the agent lives; only output ends a stall.
      this.#lastOutputAt = this.#now();
      if (line.type !== 'tool_progress') this.#activity(line);
      if (
        line.type === 'system' &&
        line.subtype === 'init' &&
        typeof line.session_id === 'string'
      ) {
        // Which credential the CLI uses for this turn; never a key.
        const apiKeySource =
          typeof line.apiKeySource === 'string' && line.apiKeySource
            ? line.apiKeySource
            : 'unknown';
        this.#deps.log('info', 'runner.job_auth', {
          jobId: this.id,
          apiKeySource,
        });
        if (
          line.session_id !== this.meta.sessionId ||
          apiKeySource !== this.meta.apiKeySource
        ) {
          this.meta.sessionId = line.session_id;
          this.meta.apiKeySource = apiKeySource;
          await this.#deps.emit({
            type: 'job.session',
            jobId: this.id,
            sessionId: line.session_id,
            apiKeySource,
          });
        }
      } else if (line.type === 'assistant') {
        // The CLI reports a rejected request as an assistant line with `error`.
        if (line.error === undefined) await this.#quotaPassed();
        const content = (line.message as { content?: unknown } | undefined)
          ?.content;
        if (!Array.isArray(content)) continue;
        const text = content
          .filter((block: { type?: string }) => block?.type === 'text')
          .map((block: { text?: string }) => block.text ?? '')
          .join('\n')
          .trim();
        if (text) this.meta.lastText = text;
        const usesTool = content.some(
          (block: { type?: string }) => block?.type === 'tool_use',
        );
        if (text && usesTool && !this.meta.ownProgress)
          this.#progress(firstLine(text, driverLimits.commentaryChars));
      } else if (line.type === 'rate_limit_event') {
        const reset = rateLimitReset(line);
        if (reset !== undefined) this.meta.rateLimitResetAt = reset;
        else if (quotaAllowed(line)) await this.#quotaPassed();
      } else if (line.type === 'result') {
        if (this.meta.turnResult) this.#keepRound(this.meta.turnResult.text);
        this.meta.turnResult = {
          isError: line.is_error === true || line.subtype !== 'success',
          text:
            typeof line.result === 'string' ? line.result : this.meta.lastText,
        };
      }
    }
    this.meta.offset = agent.offset;
    await this.#reportStoppedSubagents();
    const mcp = await this.#readNew('mcp.jsonl', this.meta.mcpOffset);
    for (const raw of mcp.lines) {
      let entry: JobMcpRecord;
      try {
        entry = JSON.parse(raw) as JobMcpRecord;
      } catch {
        continue;
      }
      if (entry.tool === 'progress') {
        this.meta.ownProgress = true;
        this.#progress(entry.text);
      } else if (entry.tool === 'delivery') this.meta.delivery = entry;
      else if (entry.tool === 'ask')
        this.meta.question = {
          questionId: randomUUID(),
          text: entry.question,
          ...(entry.options && { options: entry.options }),
        };
    }
    this.meta.mcpOffset = mcp.offset;
    await this.#readSupplements();
  }

  /** Reports the supplements the lead got since the last read. */
  async #readSupplements() {
    const log = await this.#readNew(
      supplementPaths.log,
      this.meta.supplementOffset ?? 0,
    );
    for (const raw of log.lines) {
      let entry: SupplementTaken;
      try {
        entry = JSON.parse(raw) as SupplementTaken;
      } catch {
        continue;
      }
      const acceptedAt = this.meta.supplements?.[entry.id];
      if (acceptedAt === undefined) continue;
      delete this.meta.supplements![entry.id];
      const delayMs = Math.max(0, entry.at - acceptedAt);
      this.#deps.log('info', 'runner.supplement_delivered', {
        jobId: this.id,
        supplementId: entry.id,
        delayMs,
      });
      await this.#deps.emit({
        type: 'job.supplement',
        jobId: this.id,
        supplementId: entry.id,
        delayMs,
      });
    }
    this.meta.supplementOffset = log.offset;
  }

  /** Whether supplements wait that the lead has not got yet. */
  async #supplementsWaiting() {
    try {
      return (await readdir(join(this.#dir, supplementPaths.pending))).some(
        (name) => name.endsWith('.md'),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  /** Keeps the result of the round a new result follows, for the report. */
  #keepRound(text: string) {
    const rounds = (this.meta.earlierRounds ??= []);
    rounds.push({ round: (rounds.at(-1)?.round ?? 0) + 1, text });
    let bytes = 0;
    let keep = rounds.length;
    while (keep > 0 && bytes < driverLimits.summaryBytes)
      bytes += Buffer.byteLength(rounds[--keep]!.text);
    rounds.splice(0, keep);
  }

  /**
   * Follows the lead's output in `meta.activity`: open tool calls, background
   * tasks, the end of the turn and the round the lead scheduled itself.
   */
  #activity(line: Record<string, unknown>) {
    const now = this.#now();
    const at = lineTime(line, now);
    const activity = (this.meta.activity ??= {
      at,
      background: [],
      calls: [],
      count: 0,
      turnEnded: false,
    });
    activity.at = at;
    activity.count += 1;
    const clip = (text: string) =>
      firstLine(text, driverLimits.activityTextChars);
    this.#subagentActivity(activity, line, at);
    // A subagent's lines are not the lead's: its round stays ended.
    const own = line.parent_tool_use_id == null;
    if (line.type === 'assistant' && own) {
      activity.turnEnded = false;
      activity.leadAt = at;
      delete activity.woken;
    }
    if (line.type === 'assistant') {
      for (const block of contentBlocks(line)) {
        if (block.type !== 'tool_use' || typeof block.id !== 'string') continue;
        const name = typeof block.name === 'string' ? block.name : 'tool';
        const input = (block.input ?? {}) as Record<string, unknown>;
        activity.calls.push({
          at,
          id: block.id,
          name,
          text:
            name === 'Bash' && typeof input.command === 'string'
              ? clip(input.command) || name
              : name,
        });
        if (name === 'ScheduleWakeup') {
          if (input.stop === true) delete activity.wakeAt;
          else if (typeof input.delaySeconds === 'number')
            activity.wakeAt = at + input.delaySeconds * 1000;
        }
      }
      activity.calls = activity.calls.slice(-driverLimits.activityCalls);
    } else if (line.type === 'user') {
      for (const block of contentBlocks(line)) {
        if (block.type !== 'tool_result') continue;
        const call = activity.calls.find(({ id }) => id === block.tool_use_id);
        if (!call) continue;
        activity.calls = activity.calls.filter((other) => other !== call);
        // The tool's result has the time it actually scheduled.
        const scheduled = (
          line.tool_use_result as { scheduledFor?: unknown } | undefined
        )?.scheduledFor;
        if (call.name === 'ScheduleWakeup' && typeof scheduled === 'number')
          activity.wakeAt = scheduled;
      }
    } else if (
      line.type === 'system' &&
      line.subtype === 'background_tasks_changed' &&
      Array.isArray(line.tasks)
    ) {
      const before = new Map(
        activity.background.map((task) => [task.id, task]),
      );
      const tasks = (
        line.tasks as {
          description?: unknown;
          parent_task_id?: unknown;
          task_id?: unknown;
          task_type?: unknown;
        }[]
      ).filter((task) => typeof task?.task_id === 'string');
      const ownTasks = tasks
        .filter((task) => task.parent_task_id == null)
        .map((task) => task.task_id as string);
      if (ownTasks.length) activity.ownTasks = ownTasks;
      else delete activity.ownTasks;
      activity.background = tasks.map((task) => {
        const id = task.task_id as string;
        const text =
          activity.taskCommands?.[id] ??
          (typeof task.description === 'string' && task.description.trim()
            ? clip(withoutCd(task.description))
            : String(task.task_type ?? 'task'));
        return { at: before.get(id)?.at ?? at, id, text };
      });
    } else if (
      line.type === 'system' &&
      line.subtype === 'task_started' &&
      typeof line.task_id === 'string'
    ) {
      // The task's own command, not the description the lead gave it.
      const id = line.task_id;
      const call = activity.calls.find(
        (open) => open.id === line.tool_use_id && open.name === 'Bash',
      );
      // A `Bash` call's text is its command's first line (it needs one to run).
      const command = call && withoutCd(call.text);
      if (command) {
        const commands = Object.entries(activity.taskCommands ?? {}).filter(
          ([other]) => other !== id,
        );
        activity.taskCommands = Object.fromEntries([
          ...commands.slice(1 - driverLimits.activityCalls),
          [id, command],
        ]);
        const task = activity.background.find((other) => other.id === id);
        if (task) task.text = command;
      }
    } else if (
      line.type === 'system' &&
      line.subtype === 'task_notification' &&
      typeof line.task_id === 'string' &&
      activity.ownTasks?.includes(line.task_id)
    ) {
      activity.woken = true;
    } else if (line.type === 'result') {
      activity.calls = [];
      activity.turnEnded = true;
    }
  }

  /**
   * Follows the lead's `Stop` hook: a round whose end it marked after the
   * lead's last output has ended, also while the CLI holds the result back,
   * and `lead-waits` tells a waiting hook whether the lead's process waits
   * for the lead's own background tasks or a scheduled round with no notice
   * for its next round yet. Refreshed well within `stopLimits.staleMs`.
   */
  async #followStop() {
    const activity = this.meta.activity;
    if (!activity) return;
    let stoppedAt = NaN;
    try {
      stoppedAt = Number(
        await readFile(join(this.#dir, stopPaths.stopped), 'utf8'),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (Number.isFinite(stoppedAt) && stoppedAt >= (activity.leadAt ?? 0))
      activity.turnEnded = true;
    const now = this.#now();
    await this.#leadWaits(
      !activity.woken &&
        (Boolean(activity.ownTasks?.length) ||
          (activity.wakeAt !== undefined && activity.wakeAt > now)),
    );
  }

  /** Writes or removes `lead-waits` (see `#followStop`). */
  async #leadWaits(waits: boolean) {
    const file = join(this.#dir, stopPaths.waits);
    const now = this.#now();
    if (!waits) {
      if (this.#leadWaitsAt !== null) await rm(file, { force: true });
      this.#leadWaitsAt = null;
      return;
    }
    if (
      typeof this.#leadWaitsAt === 'number' &&
      now - this.#leadWaitsAt < stopLimits.staleMs / 3
    )
      return;
    await writeFile(file, String(now));
    this.#leadWaitsAt = now;
  }

  /** Reports the subagents the stream showed stopped (`job.subagent_stopped`). */
  async #reportStoppedSubagents() {
    if (!this.#stoppedSubagents.length) return;
    const stopped = this.#stoppedSubagents;
    this.#stoppedSubagents = [];
    const err = await this.#stderrTail();
    for (const { reason, task } of stopped) {
      // The CLI says on stderr why it stopped background tasks, naming each.
      const cause = err
        .split('\n')
        .findLast(
          (line) =>
            line.includes('stopping them') && line.includes(`"${task}"`),
        );
      const why = firstLine(cause ?? reason, driverLimits.activityTextChars);
      this.#deps.log('warn', 'runner.subagent_stopped', {
        jobId: this.id,
        task,
        reason: why,
      });
      await this.#deps.emit({
        type: 'job.subagent_stopped',
        jobId: this.id,
        task,
        reason: why,
      });
    }
  }

  /**
   * Follows the lead's subagents in `activity.subagents`: a `local_agent`
   * task starts one, its own lines (`parent_tool_use_id`) update its time,
   * open calls and latest output, and the task's end notice, or the lead's
   * result for a subagent in the foreground, ends it. The lead's own
   * activity still counts its subagents' lines as before.
   */
  #subagentActivity(
    activity: LeadActivity,
    line: Record<string, unknown>,
    at: number,
  ) {
    const clip = (text: string) =>
      firstLine(text, driverLimits.activityTextChars);
    const subagents = activity.subagents ?? [];
    const end = (match: (subagent: Subagent) => boolean) => {
      const left = subagents.filter((subagent) => !match(subagent));
      if (left.length !== subagents.length) activity.subagents = left;
    };
    // Stopped or killed rather than finished: by the CLI, or by the lead.
    const stopped = (subagent: Subagent, status: unknown, summary: string) => {
      if (status !== 'killed' && status !== 'stopped') return;
      this.#stoppedSubagents.push({
        task: subagent.title,
        reason:
          summary.trim() && summary.trim() !== subagent.title
            ? `${status}: ${summary}`
            : status,
      });
    };
    if (line.type === 'system') {
      if (
        line.subtype === 'task_started' &&
        line.task_type === 'local_agent' &&
        typeof line.task_id === 'string' &&
        typeof line.tool_use_id === 'string'
      ) {
        const id = line.tool_use_id;
        const title =
          typeof line.description === 'string' ? clip(line.description) : '';
        activity.subagents = [
          ...subagents.filter((other) => other.id !== id),
          {
            at,
            background: line.is_backgrounded === true,
            calls: [],
            id,
            taskId: line.task_id,
            title: title || 'subagent',
          },
        ].slice(-driverLimits.activitySubagents);
      } else if (line.subtype === 'task_notification') {
        const subagent = subagents.find(
          ({ id, taskId }) =>
            taskId === line.task_id || id === line.tool_use_id,
        );
        if (!subagent) return;
        stopped(
          subagent,
          line.status,
          typeof line.summary === 'string' ? line.summary : '',
        );
        end((other) => other === subagent);
      } else if (line.subtype === 'task_updated') {
        const patch = (line.patch ?? {}) as {
          is_backgrounded?: unknown;
          status?: unknown;
        };
        const subagent = subagents.find(
          ({ taskId }) => taskId === line.task_id,
        );
        if (!subagent) return;
        if (patch.is_backgrounded === true) subagent.background = true;
        if (
          typeof patch.status === 'string' &&
          endedTaskStatuses.has(patch.status)
        ) {
          stopped(subagent, patch.status, '');
          end((other) => other === subagent);
        }
      } else if (line.subtype === 'task_progress') {
        const subagent = subagents.find(({ id }) => id === line.tool_use_id);
        if (subagent) subagent.at = at;
      }
      return;
    }
    const parent = line.parent_tool_use_id;
    const subagent =
      typeof parent === 'string'
        ? subagents.find(({ id }) => id === parent)
        : undefined;
    if (!subagent) {
      // The lead's result for a subagent in the foreground: it has ended.
      if (line.type === 'user' && parent == null)
        for (const block of contentBlocks(line))
          if (block.type === 'tool_result')
            end(
              ({ background, id }) => !background && id === block.tool_use_id,
            );
      return;
    }
    subagent.at = at;
    for (const block of contentBlocks(line) as (ContentBlock & {
      content?: unknown;
      text?: unknown;
    })[]) {
      if (line.type === 'assistant') {
        if (block.type === 'text' && typeof block.text === 'string') {
          const output = lastLine(block.text, driverLimits.activityTextChars);
          if (output) subagent.output = output;
        } else if (block.type === 'tool_use' && typeof block.id === 'string') {
          const name = typeof block.name === 'string' ? block.name : 'tool';
          const input = (block.input ?? {}) as Record<string, unknown>;
          subagent.calls = [
            ...subagent.calls,
            {
              id: block.id,
              text:
                name === 'Bash' && typeof input.command === 'string'
                  ? clip(withoutCd(input.command)) || name
                  : name,
            },
          ].slice(-driverLimits.activityCalls);
        }
      } else if (line.type === 'user' && block.type === 'tool_result') {
        subagent.calls = subagent.calls.filter(
          ({ id }) => id !== block.tool_use_id,
        );
        const output = lastLine(
          resultText(block.content),
          driverLimits.activityTextChars,
        );
        if (output) subagent.output = output;
      }
    }
  }

  /**
   * The lead's activity for the gateway while the job runs: how long it has
   * been quiet, the command it waits on (an open tool call, else the oldest
   * background task) and whether its turn has ended.
   */
  activity(now = this.#now()): JobActivity | undefined {
    const activity = this.meta.activity;
    if (this.meta.state !== 'running' || !activity) return;
    const call = activity.calls.at(-1);
    const running =
      call ??
      activity.background.reduce<
        LeadActivity['background'][number] | undefined
      >(
        (oldest, task) => (oldest && oldest.at <= task.at ? oldest : task),
        undefined,
      );
    return {
      jobId: this.id,
      quietMs: Math.max(0, now - activity.at),
      stallId: String(activity.count),
      ...(running && {
        command: {
          text: running.text,
          runningMs: Math.max(0, now - running.at),
          ...(!call && { background: true }),
        },
      }),
      turnEnded: activity.turnEnded,
      ...(activity.subagents?.length && {
        subagents: activity.subagents.map(({ at, calls, output, title }) => {
          const tool = calls.at(-1)?.text;
          return {
            title,
            quietMs: Math.max(0, now - at),
            ...(tool && { tool }),
            ...(output && { output }),
          };
        }),
      }),
      ...(activity.wakeAt !== undefined &&
        activity.wakeAt > now && { wakeInMs: activity.wakeAt - now }),
    };
  }

  async #exitCode() {
    try {
      return Number(
        (
          await readFile(join(this.#dir, `exit-${this.meta.turn}`), 'utf8')
        ).trim(),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async #alive() {
    let pid: string;
    try {
      pid = (await readFile(join(this.#dir, 'pid'), 'utf8')).trim();
    } catch {
      return false;
    }
    if (!/^\d+$/.test(pid)) return false;
    const result = await this.#backend.exec(`kill -0 ${pid}`);
    return result.code === 0;
  }

  /** Follows the running turn; called about once a second by the loop. */
  async poll() {
    if (this.#busy) return;
    this.#busy = true;
    try {
      if (this.meta.state === 'waiting_quota' && !this.meta.quotaProbe) {
        if (this.#now() >= (this.meta.quotaRetryAt ?? 0)) {
          delete this.meta.quotaRetryAt;
          this.meta.quotaProbe = true;
          await this.#startTurn(resumePrompt);
        }
        return;
      }
      if (!this.turnRuns) return;
      await this.#readStream();
      await this.#flushProgress();
      const code = await this.#exitCode();
      if (code === undefined) {
        if (
          this.#now() - this.#lastOutputAt > driverLimits.livenessAfterMs &&
          !(await this.#alive())
        ) {
          // The exit file may have landed between the two reads.
          if ((await this.#exitCode()) === undefined)
            await this.#fail(
              'agent_lost',
              'The agent process ended without an exit status',
              await this.#stderrTail(),
            );
          return;
        }
        await this.#followStop();
        await this.save();
        return;
      }
      await this.#readStream();
      await this.#flushProgress(true);
      await this.#turnEnded(code);
    } catch (error) {
      this.#deps.log('error', 'runner.job_poll_failed', {
        jobId: this.id,
        detail: errorDetail(error),
      });
    } finally {
      this.#busy = false;
    }
  }

  async #stderrTail() {
    try {
      return tailBytes(
        await readFile(join(this.#dir, 'agent.err'), 'utf8'),
        8192,
      );
    } catch {
      return '';
    }
  }

  /**
   * Ends the wait of a job whose retry after a usage limit got through: the
   * gateway sees it run again only now, not at every rejected retry.
   */
  async #quotaPassed() {
    if (!this.meta.quotaProbe) return;
    delete this.meta.quotaProbe;
    this.meta.state = 'running';
    await this.save();
    await this.#deps.emit({
      type: 'job.resumed',
      jobId: this.id,
      cause: 'quota',
    });
  }

  async #turnEnded(code: number) {
    const { pause, turnResult, rateLimitResetAt } = this.meta;
    let { question } = this.meta;
    const limited =
      rateLimitResetAt !== undefined && (turnResult?.isError ?? code !== 0);
    // A retry that ended for another reason reports that reason as it runs.
    if (!limited) await this.#quotaPassed();
    // A paused turn that ended on its own waits for the owner's agent, with
    // the pause reason as the question unless the lead asked its own. A usage
    // limit waits first and keeps the pause for the turn after it.
    if (!question && pause !== undefined && turnResult && !limited)
      question = this.meta.question = {
        questionId: `pause-${this.meta.turn}`,
        text: pause,
      };
    if (question) {
      this.meta.state = 'waiting_input';
      await this.save();
      await this.#deps.emit({
        type: 'job.question',
        jobId: this.id,
        ...question,
      });
      return;
    }
    if (limited) {
      const now = this.#now();
      const resetAt = rateLimitResetAt || now + driverLimits.quotaFallbackMs;
      const probed = this.meta.quotaProbe === true;
      delete this.meta.quotaProbe;
      this.meta.state = 'waiting_quota';
      // Limits can reset before the reported time: try again on the way.
      this.meta.quotaRetryAt = Math.min(
        resetAt + driverLimits.quotaResumeDelayMs,
        now + driverLimits.quotaProbeMs,
      );
      await this.save();
      // A retry the limit still rejects keeps the wait the gateway shows.
      if (probed) {
        this.#deps.log('info', 'runner.quota_still_reached', {
          jobId: this.id,
          resetAt,
          retryAt: this.meta.quotaRetryAt,
        });
        return;
      }
      await this.#deps.emit({
        type: 'job.quota',
        jobId: this.id,
        resetAt,
        detail: turnResult?.text ?? 'usage limit reached',
      });
      return;
    }
    if (!turnResult) {
      await this.#fail(
        'agent_failed',
        `The agent exited with status ${code} without a result`,
        await this.#stderrTail(),
      );
      return;
    }
    // Supplements that came after the lead's last tool call go on in the
    // same session instead of being left behind by a finished job.
    if (!turnResult.isError && (await this.#supplementsWaiting())) {
      this.#deps.log('info', 'runner.supplement_turn', { jobId: this.id });
      await this.#startTurn('', { keepRounds: true });
      return;
    }
    if (turnResult.isError) {
      await this.#finish('failed', {
        code: 'agent_failed',
        message:
          firstLine(turnResult.text, 300) ||
          `The agent exited with status ${code}`,
        detail: `${turnResult.text}\n${await this.#stderrTail()}`.trim(),
      });
      return;
    }
    await this.#finish('done');
  }

  async #fail(code: string, message: string, error: unknown) {
    const detail = typeof error === 'string' ? error : errorDetail(error);
    this.#deps.log('error', 'runner.job_failed', {
      jobId: this.id,
      code,
      detail,
    });
    await this.#finish('failed', { code, message, detail });
  }

  /**
   * Answers the pending question by resuming the session. Holds `#busy` until
   * the new turn has started, so `poll()` never sees `running` with the
   * answered turn's exit file and question still in place.
   */
  async reply(questionId: string, text: string) {
    while (this.#busy) await new Promise((resolve) => setTimeout(resolve, 100));
    this.#busy = true;
    try {
      if (this.meta.state !== 'waiting_input')
        throw Object.assign(new Error('The job is not waiting for an answer'), {
          code: 'not_waiting',
        });
      if (this.meta.question && this.meta.question.questionId !== questionId)
        throw Object.assign(new Error('The question was already answered'), {
          code: 'stale_question',
        });
      // The answer resumes a paused lead: its tool calls run again.
      await rm(join(this.#dir, 'pause'), { force: true });
      delete this.meta.pause;
      this.meta.state = 'running';
      await this.#deps.emit({
        type: 'job.resumed',
        jobId: this.id,
        cause: 'reply',
      });
      await this.#startTurn(text);
    } finally {
      this.#busy = false;
    }
  }

  /**
   * Pauses the running job (`job.pause`): the lead's tool hook refuses its
   * next tool call with `reason`, and the end of its turn waits for an answer
   * instead of finishing, keeping the branch and working tree. A job that is
   * not running ignores it.
   */
  async pause(reason: string) {
    while (this.#busy) await new Promise((resolve) => setTimeout(resolve, 100));
    this.#busy = true;
    try {
      if (this.meta.state !== 'running') return;
      await writeFile(join(this.#dir, 'pause'), reason);
      this.meta.pause = reason;
      await this.save();
      this.#deps.log('info', 'runner.job_paused', { jobId: this.id, reason });
    } finally {
      this.#busy = false;
    }
  }

  /**
   * Stores a supplement (`job.supplement`) for the lead of this unfinished
   * job: its hook hands it over at the end of the lead's next own tool call,
   * or the next turn's prompt carries it. Refused with `job_finished` once
   * the job has ended.
   */
  async supplement(supplementId: string, text: string) {
    while (this.#busy) await new Promise((resolve) => setTimeout(resolve, 100));
    this.#busy = true;
    try {
      if (isFinalState(this.meta.state))
        throw Object.assign(new Error('The job has ended'), {
          code: 'job_finished',
        });
      const supplements = (this.meta.supplements ??= {});
      // A request the gateway sends again keeps the first one.
      if (supplements[supplementId] !== undefined) return;
      const at = this.#now();
      // Recorded first, so the delivery the hook logs always finds it.
      supplements[supplementId] = at;
      await this.save();
      const pending = join(this.#dir, supplementPaths.pending);
      await mkdir(pending, { recursive: true });
      const name = supplementFile(at, supplementId);
      // Written beside the directory first, so the hook never reads half.
      const temporary = join(this.#dir, `${name}.tmp`);
      await writeFile(temporary, `${supplementHeader}\n\n${text}`);
      await rename(temporary, join(pending, name));
      this.#deps.log('info', 'runner.supplement_accepted', {
        jobId: this.id,
        supplementId,
        state: this.meta.state,
      });
    } finally {
      this.#busy = false;
    }
  }

  async #kill() {
    let pid = '';
    try {
      pid = (await readFile(join(this.#dir, 'pid'), 'utf8')).trim();
    } catch {
      // Never started.
    }
    const tree = this.meta.tree;
    const cwdKill = tree
      ? `for p in /proc/[0-9]*; do case "$(readlink "$p/cwd" 2>/dev/null)" in ${shellQuote(tree)}|${shellQuote(tree)}/*) kill -KILL "\${p#/proc/}" 2>/dev/null;; esac; done`
      : ':';
    if (/^\d+$/.test(pid)) {
      await this.#backend.exec(`kill -TERM -${pid} 2>/dev/null; true`);
      const deadline = this.#now() + driverLimits.killGraceMs;
      while (this.#now() < deadline) {
        if (
          (await this.#backend.exec(`kill -0 -${pid} 2>/dev/null`)).code !== 0
        )
          break;
        await new Promise((resolve) =>
          setTimeout(resolve, driverLimits.killCheckMs),
        );
      }
      await this.#backend.exec(`kill -KILL -${pid} 2>/dev/null; true`);
    }
    await this.#backend.exec(`${cwdKill}; true`);
  }

  /** Stops the agent and finishes the job as cancelled or timed out. */
  async cancel(reason: 'runner_removed' | 'superseded' | 'timeout' | 'user') {
    if (isFinalState(this.meta.state)) return;
    while (this.#busy) await new Promise((resolve) => setTimeout(resolve, 100));
    this.#busy = true;
    try {
      await this.#kill();
      await this.#readStream().catch(() => {});
      await this.#finish(reason === 'timeout' ? 'timed_out' : 'cancelled');
    } finally {
      this.#busy = false;
    }
  }

  async #finish(status: RunnerJobResultMessage['status'], error?: RunnerError) {
    const { dispatch, tree, baseSha } = this.meta;
    const latest = this.meta.turnResult?.text ?? this.meta.lastText;
    const summary = headBytes(
      jobReport(latest, this.meta.earlierRounds),
      driverLimits.summaryBytes,
    );
    const report = this.meta.delivery;
    const result: RunnerJobResultMessage = {
      status,
      summary,
      branch: dispatch.branch,
      baseSha,
      headSha: null,
      pushed: false,
      delivery:
        dispatch.delivery === null
          ? null
          : {
              mode: dispatch.delivery,
              ref: branchName(report?.ref),
              sha: report?.sha ?? null,
              ...(report?.url && { url: report.url }),
              ...(report?.compareUrl && { compareUrl: report.compareUrl }),
              ...(report?.error && { error: report.error }),
            },
      commits: [],
      diffstat: { files: 0, insertions: 0, deletions: 0, perFile: [] },
      // Only the latest round's report: an earlier one's tests are stale.
      testTail: testTail(headBytes(latest, driverLimits.summaryBytes)),
      ...(this.meta.identity?.note && { notes: [this.meta.identity.note] }),
      ...(error && { error }),
    };
    await this.#reclaim();
    // A query has no branch: nothing to collect or check.
    if (tree && dispatch.branch !== null && this.meta.mirror) {
      try {
        Object.assign(
          result,
          await collectResult(this.#deps.git, {
            base: dispatch.base,
            tree,
            ...(report?.base && { from: report.base }),
          }),
        );
      } catch (collectError) {
        this.#deps.log('error', 'runner.result_failed', {
          jobId: this.id,
          detail: errorDetail(collectError),
        });
      }
      result.pushed = await this.#checkDelivery(status, result.delivery);
      if (result.pushed) await this.#pushCheckNotes(result.delivery);
      await this.#checkCoAuthor(tree, result, report?.base);
    }
    this.meta.state = status;
    this.meta.finishedAt = this.#now();
    await this.save();
    await this.#deps.emit({ type: 'job.result', jobId: this.id, ...result });
    await this.cleanup(dispatch.branch !== null && !result.pushed);
    this.#deps.onFinal(this.id);
  }

  /**
   * Checks the lead's delivery report against the remote. The lead pushes
   * with the runner's credentials; a finished job without a report, or a
   * report the remote does not match, is noted in the delivery's error. A
   * job commit that the reported branch no longer has but the base does, as
   * after a merge that deleted the branch, is delivered and marked `merged`.
   */
  async #checkDelivery(
    status: RunnerJobResultMessage['status'],
    delivery: RunnerJobResultMessage['delivery'],
  ) {
    const repo = this.meta.dispatch.repo;
    if (!delivery || !repo) return false;
    const problem = (text: string) => {
      delivery.error = [delivery.error, text].filter(Boolean).join('\n\n');
      return false;
    };
    if (!delivery.ref || !delivery.sha)
      return status === 'done' && !delivery.error
        ? problem(
            'The lead did not report a delivery, so nothing is known to be pushed.',
          )
        : false;
    try {
      const found = await remoteContains(this.#deps.git, {
        base: this.meta.dispatch.base,
        ref: delivery.ref,
        repo,
        sha: delivery.sha,
        startSha: this.meta.baseSha,
      });
      if (found === 'base') delivery.merged = true;
      if (found) return true;
      return problem(
        `The runner did not find ${delivery.sha} on origin/${delivery.ref}.`,
      );
    } catch (checkError) {
      const detail = errorDetail(checkError);
      this.#deps.log('error', 'runner.delivery_check_failed', {
        jobId: this.id,
        detail,
      });
      return problem(
        `The runner could not check origin/${delivery.ref}: ${detail}`,
      );
    }
  }

  /**
   * After a delivery the remote has, pushes the mirror's record of full
   * check passes (`pushCheckNotes`), in every delivery mode. A failure is
   * logged in full and noted in the delivery's error; the job still counts
   * as delivered.
   */
  async #pushCheckNotes(delivery: RunnerJobResultMessage['delivery']) {
    const { mirror, dispatch, fetchUrl = 'given' } = this.meta;
    if (!mirror || !dispatch.repo) return;
    try {
      const pushed = await pushCheckNotes(this.#deps.git, {
        identity: this.#deps.frameworkIdentity(),
        mirror,
        remote: { fetchUrl, repo: dispatch.repo },
      });
      if (pushed === 'pushed')
        this.#deps.log('info', 'runner.check_notes_pushed', { jobId: this.id });
    } catch (error) {
      const detail = errorDetail(error);
      this.#deps.log('error', 'runner.check_notes_failed', {
        jobId: this.id,
        detail,
      });
      if (delivery)
        delivery.error = [
          delivery.error,
          `The runner could not push ${checksRef}, so later checks of the same tree run again: ${detail}`,
        ]
          .filter(Boolean)
          .join('\n\n');
    }
  }

  /**
   * Notes in the delivery's error the job's commits that lack the
   * co-author trailer, such as ones pushed with `--no-verify` past the
   * `pre-push` hook: those from the base the lead reported (else
   * `origin/<base>`) to the pushed commit (else `HEAD`). A job that did not
   * finish and pushed nothing is not checked.
   */
  async #checkCoAuthor(
    tree: string,
    result: RunnerJobResultMessage,
    from: string | undefined,
  ) {
    const { coAuthor, author } = this.meta.identity ?? {};
    const delivery = result.delivery;
    if (
      !coAuthor ||
      !author ||
      !delivery ||
      (!result.pushed && result.status !== 'done')
    )
      return;
    try {
      const missing = await commitsWithoutCoAuthor(this.#deps.git, {
        base: this.meta.dispatch.base,
        // Only the job's own commits: those its author identity committed
        // since it started, so a newer base's commits are left out.
        committer: author.email,
        email: coAuthor.email,
        head: result.pushed && delivery.sha ? delivery.sha : 'HEAD',
        since: Math.floor((this.meta.startedAt ?? 0) / 1000),
        tree,
        ...(from && { from }),
      });
      if (!missing.length) return;
      // Neither the co-author's name nor email: the result is stored on the
      // gateway, which never keeps the machine's identity.
      const base = this.meta.dispatch.base;
      const list = (onBase: boolean) =>
        missing
          .filter((commit) => commit.onBase === onBase)
          .map((commit) => `- ${commit.sha} ${commit.subject}`);
      const branchOnly = list(false);
      const onBase = list(true);
      const text = [
        ...(branchOnly.length
          ? [
              `${coAuthorMissing.branch}: rewrite them with git rebase --exec 'git commit --amend --no-edit' origin/${base} and push the job branch again.`,
              ...branchOnly,
            ]
          : []),
        ...(onBase.length
          ? [
              `${coAuthorMissing.base} ${base}: rewriting them would need a force push of ${base}.`,
              ...onBase,
            ]
          : []),
      ].join('\n');
      delivery.error = [delivery.error, text].filter(Boolean).join('\n\n');
    } catch (checkError) {
      const detail = errorDetail(checkError);
      this.#deps.log('error', 'runner.co_author_check_failed', {
        jobId: this.id,
        detail,
      });
      delivery.error = [
        delivery.error,
        `The runner could not check the commits for the Co-authored-by trailer: ${detail}`,
      ]
        .filter(Boolean)
        .join('\n\n');
    }
  }

  /**
   * Removes the worktree (salvaging unpushed work), the lead's `TMPDIR` and an
   * isolated container.
   */
  async cleanup(salvage: boolean) {
    const { mirror, tree } = this.meta;
    // Files there may belong to container root.
    await this.#backend
      .exec(`rm -rf ${shellQuote(this.#tmp)}`)
      .catch((error: unknown) =>
        this.#deps.log('error', 'runner.cleanup_failed', {
          jobId: this.id,
          detail: errorDetail(error),
        }),
      );
    if (tree)
      try {
        if (mirror)
          await removeWorktree(this.#deps.git, {
            jobId: this.id,
            salvage,
            tree,
          });
        // A query's plain directory may hold files owned by container root.
        else await this.#backend.exec(`rm -rf ${shellQuote(tree)}`);
      } catch (error) {
        this.#deps.log('error', 'runner.cleanup_failed', {
          jobId: this.id,
          detail: errorDetail(error),
        });
      }
    if (this.#backend.remove)
      await this.#backend.remove().catch((error: unknown) =>
        this.#deps.log('error', 'runner.cleanup_failed', {
          jobId: this.id,
          detail: errorDetail(error),
        }),
      );
  }

  /** The age of the job directory, for pruning old finished jobs. */
  async age() {
    try {
      return this.#now() - (await stat(join(this.#dir, 'meta.json'))).mtimeMs;
    } catch {
      return 0;
    }
  }
}
