/**
 * Messages between the gateway's runner hub and `tsugimori runner connect`.
 * The runner imports this file through `@tsugimori/core/runner-protocol`
 * without loading the rest of core, so it must stay free of imports.
 */

/**
 * Bumped whenever a message changes incompatibly or a new request is added.
 * 2 added `runner.exec`; the gateway refuses it on an older runner. 3 added
 * `job.pause`. 4 added `job.supplement`. 5 added the `gh` login
 * (`login.start` and `login.prompt` with `tool: 'gh'`, `login.cancel`), the
 * `tools` report, `pr.find` and the job's `ghToken`.
 */
export const runnerProtocol = 6;
/** The first protocol whose runners answer `runner.exec`. */
export const runnerExecProtocol = 2;
/** The first protocol whose runners answer `job.pause`. */
export const runnerPauseProtocol = 3;
/** The first protocol whose runners answer `job.supplement`. */
export const runnerSupplementProtocol = 4;
/**
 * The first protocol whose runners log `gh` in (`login.start` with
 * `tool: 'gh'`), answer `login.cancel` and `pr.find`, and keep a job's
 * `ghToken` in memory only. An older runner ignores `tool` and would start a
 * Claude login, and would write `ghToken` into the job's `meta.json`.
 */
export const runnerGhProtocol = 5;
/**
 * The first protocol whose runners follow the gateway's Claude CLI version
 * (`welcome.claudeCli`, `claude.cli`).
 */
export const runnerClaudeCliProtocol = 6;
/** The oldest runner protocol the gateway still accepts. */
export const minRunnerProtocol = 1;

export const runnerPaths = {
  pair: '/runner/pair',
  socket: '/runner',
} as const;

export const runnerCloseCodes = {
  /** The gateway is stopping; reconnect with backoff. */
  goingAway: 1001,
  /** The runner was removed or its token revoked; exit and do not restart. */
  revoked: 4401,
  /** A newer connection from the same runner replaced this one. */
  replaced: 4409,
  /** The runner's protocol is outside the accepted range; update first. */
  updateRequired: 4426,
} as const;

/** Exit status that tells systemd to restart the runner from the new revision. */
export const runnerUpdateExitCode = 75;

export const runnerFrameBytes = 1024 * 1024;
/**
 * Characters of a running command's first line, and of each text of a
 * subagent, that `activity` carries.
 */
export const runnerActivityCommandChars = 200;
export const runnerDiffChunkBytes = 256 * 1024;

/**
 * Limits of a direct run (`runner.exec`): its own slots beside the lead job
 * slots, the default and longest run, and the bytes of stdout and of stderr
 * that come back; the rest is cut and the result says so.
 */
export const runnerExecLimits = {
  concurrent: 2,
  defaultTimeoutMs: 60_000,
  maxTimeoutMs: 300_000,
  outputBytes: 64 * 1024,
} as const;

/** Where `runner.exec` connects: `user@host` or `user@host:port`. */
export interface RunnerExecTarget {
  /** `user@host`, passed to ssh after `--`. */
  destination: string;
  port?: number;
}

/**
 * Parses the `host` of `runner.exec`. `unsafe` is a value that starts with
 * `-` or contains whitespace, which could turn into an ssh option or a
 * second argument; `format` is anything else that is not `user@host` or
 * `user@host:port`.
 */
export function parseRunnerExecTarget(
  text: string,
): RunnerExecTarget | { error: 'format' | 'unsafe' } {
  if (text.startsWith('-') || /\s/u.test(text)) return { error: 'unsafe' };
  const match =
    /^([A-Za-z0-9._][A-Za-z0-9._-]*)@([A-Za-z0-9][A-Za-z0-9.-]*|\[[0-9A-Fa-f:.]+\])(?::(\d{1,5}))?$/u.exec(
      text,
    );
  if (!match) return { error: 'format' };
  const [, user, host, port] = match;
  const destination = `${user}@${host!.replace(/^\[|\]$/gu, '')}`;
  if (port === undefined) return { destination };
  const number = Number(port);
  return number >= 1 && number <= 65_535
    ? { destination, port: number }
    : { error: 'format' };
}

const privateKeyBlock =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gu;

/**
 * Replaces private key blocks, including one cut off before its END line,
 * with `[REDACTED]`. Only for plain text such as command output: in JSON a
 * cut-off block would take the rest of the document with it.
 */
export function redactPrivateKeys(text: string) {
  return text.replace(privateKeyBlock, '[REDACTED]');
}

/** What a direct run returned: its output already cut and redacted. */
export interface RunnerExecResult {
  /** The exit status of ssh, or of `timeout` when the run timed out. */
  exitCode: number;
  stderr: string;
  /** Bytes the command wrote to stderr, before the cut. */
  stderrBytes: number;
  stderrTruncated: boolean;
  stdout: string;
  stdoutBytes: number;
  stdoutTruncated: boolean;
  timedOut: boolean;
}

export type RunnerBackendKind = 'podman' | 'docker' | 'host';

/**
 * Command-line tools a runner can install in its image when it is set up:
 * `gh` (GitHub) and `glab` (GitLab). Their logins come from `runner.share`
 * or `runner.env`; `gh` can also log in with a relayed device flow
 * (`login.start` with `tool: 'gh'`).
 */
export const runnerTools = ['gh', 'glab'] as const;
export type RunnerTool = (typeof runnerTools)[number];

/**
 * Parses a tool choice such as `gh,glab`, `glab` or `none` (no tools), as
 * given to `runner connect --tools` and `/setup add runner --tools`. Returns
 * undefined for anything else.
 */
export function parseRunnerTools(text: string): RunnerTool[] | undefined {
  const value = text.trim().toLowerCase();
  if (value === 'none') return [];
  const names = value.split(/[\s,+]+/u).filter(Boolean);
  if (
    !names.length ||
    names.some((name) => !(runnerTools as readonly string[]).includes(name))
  )
    return undefined;
  return runnerTools.filter((tool) => names.includes(tool));
}

/** The host kind of a git remote, for opening a pull or merge request. */
export function forgeOf(repo: null | string): 'github' | 'gitlab' | undefined {
  if (!repo) return;
  const host = (
    /^[\w.-]+@([\w.-]+):/u.exec(repo)?.[1] ??
    /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)/iu.exec(repo)?.[1] ??
    ''
  ).toLowerCase();
  if (host.includes('github')) return 'github';
  if (host.includes('gitlab')) return 'gitlab';
}

/**
 * `OWNER/REPO` of a GitHub remote, as `gh --repo` takes it; undefined for
 * anything else.
 */
export function githubRepo(repo: null | string) {
  if (forgeOf(repo) !== 'github') return;
  const path =
    /^[\w.-]+@[\w.-]+:(.+)$/u.exec(repo!)?.[1] ??
    /^[a-z][a-z0-9+.-]*:\/\/[^/]+\/(.+)$/iu.exec(repo!)?.[1];
  const match = path && /^([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/u.exec(path);
  return match ? `${match[1]}/${match[2]}` : undefined;
}

/** The tools a runner can log in through the owner's DM. */
export type RunnerLoginTool = 'claude' | 'gh';

/**
 * How long a `gh` device code stays valid: GitHub's device flow gives 15
 * minutes (`expires_in: 900`).
 */
export const ghDeviceCodeMs = 15 * 60_000;

/** The CLI that opens a pull or merge request on a forge. */
export const forgeTools = {
  github: 'gh',
  gitlab: 'glab',
} as const satisfies Record<
  NonNullable<ReturnType<typeof forgeOf>>,
  RunnerTool
>;

/** `gh,glab`, `gh` or `none`: the argument form of a tool choice. */
export function formatRunnerTools(tools: readonly RunnerTool[]) {
  return tools.length ? tools.join(',') : 'none';
}

/** The commands that remove a runner from its machine (§10.4). */
export function runnerCleanupCommands(
  id: string,
  backend?: null | string,
  dir = '~/tsugimori-runner',
) {
  const engine = backend === 'docker' ? 'docker' : 'podman';
  return [
    'systemctl --user disable --now tsugimori-runner',
    ...(backend === 'host'
      ? []
      : [
          `${engine} rm -f tsugimori-runner-${id}`,
          `${engine} volume rm tsugimori-runner-${id}-home`,
        ]),
    `rm -r ${dir}`,
  ];
}

/**
 * What a Claude login prompt without a link asks for, sent as its
 * `userCode`; the gateway words the question from it.
 */
export const claudeSecretQuestions = {
  'api-key': 'API key',
  token: 'token',
  workspace: 'workspace ID',
  workspaceNotFound: 'workspace ID (not found)',
} as const;

/**
 * Error codes of a failed Claude API key login (`login.result`), which the
 * gateway words in the workspace locale: `key_invalid` (not an `sk-ant-` key),
 * `key_rejected` (401), `key_forbidden` (403, `detail` is the API error),
 * `key_unverified` (network error, 429, 5xx; `detail` is the status),
 * `model_not_found` (the API does not know the model ID of the check;
 * `detail` is that ID) and
 * `login_cancelled` (the owner answered the workspace question with `cancel`).
 */
export type ClaudeKeyLoginError =
  | 'key_forbidden'
  | 'key_invalid'
  | 'key_rejected'
  | 'key_unverified'
  | 'login_cancelled'
  | 'model_not_found';

export interface RunnerError {
  code: string;
  /** Full detail: message, cause chain, stack or stderr, already redacted. */
  detail?: string;
  message: string;
}

/**
 * The Claude login a gateway-host runner's jobs use, without the secret:
 * `source` is the gateway's `claude-sdk` agent login or the runner's own
 * (`/setup login <runner> api-key|token`), `type` an API key (with its
 * `sk-ant-xxx` `prefix` and `workspaceId` when set), a setup token, or the
 * shared browser login file (`subscription`).
 */
export interface RunnerClaudeAuth {
  prefix?: string;
  source: 'gateway' | 'runner';
  type: 'api-key' | 'subscription' | 'token';
  workspaceId?: string;
}

export interface RunnerCapabilities {
  agents: {
    account?: string;
    /** Which login jobs use; reported by a gateway-host runner only. */
    auth?: RunnerClaudeAuth;
    /**
     * Why jobs do not run the version the gateway sent (`claude.cli`), such
     * as a failed download or image build; absent once they do, and while
     * the switch waits for running turns to end.
     */
    cliError?: string;
    kind: 'claude';
    login: 'expired' | 'missing' | 'ok' | 'shared';
    /**
     * When a browser login, the runner's own or the shared one, ends in Unix
     * milliseconds; absent for a token, an API key or an unreadable file.
     */
    loginExpiresAt?: number;
    /**
     * The Claude CLI version jobs run, as `claude --version` reports it
     * where they run.
     */
    version?: string;
  }[];
  arch: string;
  backend: RunnerBackendKind;
  backendErrors: { backend: RunnerBackendKind; error: string; fix: string }[];
  gatewayHost?: {
    claudeHome: boolean;
    data: boolean;
    journal: { available: boolean; error?: string };
  };
  git: GitIdentity;
  hostname: string;
  /**
   * The tools in `tools` that are logged in with the jobs' environment
   * (`gh auth status`, `glab auth status`), checked when the runner connects.
   */
  loggedInTools: RunnerTool[];
  maxJobs: number;
  os: string;
  /** Whether a proxy is in use and the `NO_PROXY` value; never the proxy URL. */
  proxy: { https: boolean; noProxy?: string };
  sshPublicKey: string;
  /**
   * `gh` and `glab` where jobs run: installed in the image for a container
   * backend, found on the PATH for `host`.
   */
  tools: RunnerTool[];
}

export type RunnerJobState =
  | 'queued'
  | 'running'
  | 'waiting_input'
  | 'waiting_quota'
  | 'done'
  | 'failed'
  | 'cancelled'
  | 'timed_out';

export interface RunnerQueuedReason {
  code: 'agent_login' | 'resources' | 'updating';
  detail?: string;
}

/**
 * Whose git identity a change job commits with, per project. `framework` is
 * the runner's own identity (`runner.json` `git`), `host` the global
 * `user.name` and `user.email` of the runner's machine. With two values the
 * first is the author and committer and the second is added as a
 * `Co-authored-by` trailer.
 */
export const commitIdentities = [
  'framework',
  'host',
  'framework+host',
  'host+framework',
] as const;

export type CommitIdentity = (typeof commitIdentities)[number];

/** The value of a project that sets none, and of an unregistered repository. */
export const defaultCommitIdentity: CommitIdentity = 'framework+host';

/** A git identity: a name and an email. */
export interface GitIdentity {
  email: string;
  name: string;
}

/**
 * Headings in a job result's delivery error for the job's commits without
 * the `Co-authored-by` trailer, by where they are; the gateway tells the two
 * apart by them. Neither names the co-author.
 */
export const coAuthorMissing = {
  base: 'Commits without the Co-authored-by trailer, already on the base branch',
  branch: 'Commits without the Co-authored-by trailer, only on the job branch',
} as const;

/** `Name <email>`, as git writes an identity. */
export function formatGitIdentity({ email, name }: GitIdentity) {
  return `${name} <${email}>`;
}

/**
 * Reads `Name <email>` (or `Name email`); undefined unless both parts are
 * there and the email has one `@` and no spaces or angle brackets.
 */
export function parseGitIdentity(text: string): GitIdentity | undefined {
  const match = /^([^<>\n]+?)\s+<?([^<>\s@]+@[^<>\s@]+)>?$/u.exec(text.trim());
  return match ? { name: match[1]!.trim(), email: match[2]! } : undefined;
}

/** How a change job's lead delivers its work (see `DeliveryMode` in the SDK). */
export type RunnerDeliveryMode = 'branch' | 'direct' | 'pr';

/** What the lead reported with its `delivery` tool, plus the mode. */
export interface RunnerDelivery {
  /** The page where a pull/merge request can be opened, when none was. */
  compareUrl?: string;
  /** The full error of a failed push or pull/merge request. */
  error?: string;
  /**
   * Set by the runner when the remote `ref` no longer has `sha` but the base
   * branch does, as after a merged pull request whose branch was deleted.
   */
  merged?: true;
  mode: RunnerDeliveryMode;
  ref: null | string;
  sha: null | string;
  /** The pull/merge request the lead opened or updated. */
  url?: string;
}

export interface RunnerJobResultMessage {
  baseSha: null | string;
  /** Null for a query job, which has no branch. */
  branch: null | string;
  commits: { sha: string; subject: string }[];
  /** Null for a query job. */
  delivery: null | RunnerDelivery;
  diffstat: {
    deletions: number;
    files: number;
    insertions: number;
    perFile: { deletions: number; insertions: number; path: string }[];
  };
  error?: RunnerError;
  headSha: null | string;
  /**
   * Things the owner should know about how the job ran that are not errors,
   * such as a commit identity that fell back to the runner's own.
   */
  notes?: string[];
  /**
   * Whether the runner found `delivery.sha` on the remote `delivery.ref`, or
   * on the base when `delivery.merged`.
   */
  pushed: boolean;
  status: 'cancelled' | 'done' | 'failed' | 'timed_out';
  summary: string;
  testTail: string;
}

/** Job events: stored in the runner's outbox until the gateway acknowledges them. */
export type RunnerJobEvent = { jobId: string; seq: number } & (
  | {
      /** The Claude login the job runs with, on a gateway-host runner. */
      login?: RunnerClaudeAuth;
      type: 'job.accepted';
    }
  | { reason: RunnerQueuedReason; type: 'job.queued' }
  | {
      baseSha: null | string;
      branch: null | string;
      sessionId: null | string;
      type: 'job.started';
    }
  | { at: number; text: string; type: 'job.progress' }
  | {
      options?: string[];
      questionId: string;
      text: string;
      type: 'job.question';
    }
  | { detail: string; resetAt: number; type: 'job.quota' }
  | { cause: 'quota' | 'reconnect' | 'reply'; type: 'job.resumed' }
  | ({ type: 'job.result' } & RunnerJobResultMessage)
  | ({ type: 'job.error' } & RunnerError)
  /**
   * The lead's session from the CLI init event, sent when the session or
   * `apiKeySource` changes. `apiKeySource` is the credential source the CLI
   * reports (`ANTHROPIC_API_KEY`, `none`, `unknown` when absent); never a key.
   */
  | { apiKeySource?: string; sessionId: string; type: 'job.session' }
  /**
   * The lead got a supplement (`job.supplement`): in the session at the end
   * of one of its own tool calls, or with the prompt of its next turn.
   * `delayMs` runs from when the runner accepted it.
   */
  | { delayMs: number; supplementId: string; type: 'job.supplement' }
  /**
   * A subagent of the lead was stopped or killed before it finished, by the
   * CLI or by the lead: its description and why.
   */
  | { reason: string; task: string; type: 'job.subagent_stopped' }
);

/** One running subagent of a job's lead (`RunnerJobActivity.subagents`). */
export interface RunnerSubagentActivity {
  output?: string;
  quietMs: number;
  title: string;
  tool?: string;
}

/**
 * What a running job's lead is doing, as the runner sees it in the lead's
 * stream. Times are durations the runner measured, so the gateway never
 * compares its clock with the runner's.
 */
export interface RunnerJobActivity {
  /**
   * The command or tool call still without a result, else the oldest
   * background task (shell command or subagent) still running: a shell
   * command's first line, a tool's name or a subagent's description.
   */
  command?: { runningMs: number; text: string };
  jobId: string;
  /**
   * Since the lead's last output: any stream line except the heartbeat of a
   * running command, so subagent output and tool results count.
   */
  quietMs: number;
  /** The same while no new output arrives; a new value is a new stall. */
  stallId: string;
  /**
   * The lead's subagents still running, oldest first: the description the
   * lead gave each, its open tool call (a shell command's first line or the
   * tool's name), the last line of its latest text or tool result, and the
   * time since its last line. Ended subagents are left out.
   */
  subagents?: RunnerSubagentActivity[];
  /**
   * The lead ended its round and its process waits, also before the CLI
   * writes the round's result, which it holds while background tasks run.
   */
  turnEnded: boolean;
  /** Until the next round the lead scheduled itself, when one is pending. */
  wakeInMs?: number;
}

export type RunnerMessage =
  | RunnerJobEvent
  /** Every running job's activity, sent once a minute; never acknowledged. */
  | { jobs: RunnerJobActivity[]; type: 'activity' }
  | {
      capabilities: RunnerCapabilities;
      jobs: {
        branch?: null | string;
        jobId: string;
        /** Why a job the runner holds is still queued. */
        reason?: RunnerQueuedReason;
        seq: number;
        sessionId?: string;
        state: RunnerJobState;
      }[];
      protocol: number;
      sha: string;
      type: 'hello';
      version: string;
    }
  | {
      blocked?: { code: 'resources'; detail: string };
      free: number;
      maxJobs: number;
      resources: {
        cpus: number;
        diskFreeBytes: number;
        memAvailableBytes: number;
      };
      type: 'capacity';
    }
  /** The agents' login state, sent when it changed since the last report. */
  | { agents: RunnerCapabilities['agents']; type: 'agents' }
  | { requestId: string; type: 'done' }
  | ({ requestId: string; type: 'error' } & RunnerError)
  | {
      nextOffset?: number;
      requestId: string;
      text: string;
      type: 'diff.chunk';
    }
  | ({ requestId: string; type: 'exec.result' } & RunnerExecResult)
  | {
      expiresAt: number;
      loginId: string;
      needsCode: boolean;
      tool: RunnerLoginTool;
      type: 'login.prompt';
      url: string;
      /**
       * The device code of a link, or, for a Claude prompt without one, a
       * value of `claudeSecretQuestions`.
       */
      userCode?: string;
    }
  /**
   * How a login ended. A `gh` login that failed has `error.code`
   * `login_cancelled` (`login.cancel`), `login_expired` (the device code ran
   * out before the owner authorized it) or another code. Absent `tool` is
   * `claude` (protocol 4 and older).
   */
  | {
      account?: string;
      /**
       * The API key checks of an `api-key` login, in order, for the
       * gateway's trace and log: status, API error, model, whether the
       * workspace header went along, and the branch taken. They hold no key.
       */
      checks?: readonly Readonly<
        Record<string, boolean | null | number | string>
      >[];
      error?: RunnerError;
      loginId: string;
      ok: boolean;
      tool?: RunnerLoginTool;
      type: 'login.result';
    }
  /**
   * The logged-in tools (`RunnerCapabilities.loggedInTools`), sent when they
   * changed since the last report, such as after a `gh` login, also one the
   * runner found a lead running itself.
   */
  | { loggedInTools: RunnerTool[]; type: 'tools' }
  /** The pull requests `pr.find` found, newest first. */
  | {
      prs: { state: string; url: string }[];
      requestId: string;
      type: 'pr.found';
    }
  | {
      detail?: string;
      event: string;
      fields?: Record<string, boolean | null | number | string>;
      level: 'error' | 'info' | 'warn';
      type: 'log';
    }
  | {
      error?: string;
      fromSha: string;
      ok: boolean;
      toSha: string;
      type: 'runner.update';
    };

/**
 * One requirement for a lead agent on the runner. A change job works on
 * `branch`; a query job (`query: true`) answers a read-only request, has no
 * branch and pushes nothing, and may have no repository at all.
 */
export interface RunnerDispatch {
  activeMs: number;
  agent: { kind: 'claude'; model?: string };
  base: string;
  branch: null | string;
  /**
   * The project's commit identity; null when the project sets none or the
   * repository is not registered, which the runner treats as
   * `defaultCommitIdentity` but falls back to `framework` when the machine
   * has no global git identity. Ignored for a query.
   */
  commitIdentity: CommitIdentity | null;
  continue?: { branch: null | string; sessionId: null | string };
  /** How the lead delivers a change job; null for a query. */
  delivery: null | RunnerDeliveryMode;
  /**
   * The gateway host's `gh` token for a `pr` job on a runner with
   * `shareHostGh` on: the job's `GH_TOKEN`. The runner keeps it in memory
   * only and redacts it; it never goes into `meta.json`, logs or results.
   */
  ghToken?: string;
  isolated: boolean;
  jobId: string;
  label: string;
  prompt: string;
  query: boolean;
  repo: null | string;
  requestId: string;
  timeoutMs: number;
  type: 'job.dispatch';
}

export type GatewayMessage =
  | RunnerDispatch
  | {
      /**
       * The exact Claude CLI version the gateway runs (the version
       * `plugins["agent-claude-sdk"].cliVersion` resolved to, or the one the
       * Agent SDK bundles when it fell back). Jobs switch to it once no turn
       * runs. Absent when the gateway has no Claude agent plugin.
       */
      claudeCli?: string;
      gatewaySha: string;
      /**
       * `ghToken` again for kept jobs that get one (see `RunnerDispatch`),
       * because a restarted runner no longer has it.
       */
      ghTokens?: { ghToken: string; jobId: string }[];
      heartbeatSec: number;
      locale: 'en' | 'zh-TW';
      minProtocol: number;
      protocol: number;
      reconcile: {
        cancel: { jobId: string; reason: string }[];
        keep: string[];
      };
      type: 'welcome';
      update?: { required: boolean; sha: string };
    }
  /** The gateway's Claude CLI version changed (`welcome.claudeCli`). */
  | { type: 'claude.cli'; version: string }
  | { jobId: string; seq: number; type: 'ack' }
  /**
   * Asks a gateway-host runner to work out its Claude login again and send
   * `agents` when it changed, because the gateway's own agent login it
   * follows changed. No answer; a runner that is not connected reports at
   * its next `hello` anyway.
   */
  | { type: 'agents.check' }
  | {
      by: 'lead' | 'owner';
      jobId: string;
      questionId: string;
      requestId: string;
      text: string;
      type: 'job.reply';
    }
  | {
      jobId: string;
      reason: 'runner_removed' | 'superseded' | 'timeout' | 'user';
      requestId: string;
      type: 'job.cancel';
    }
  /**
   * Pauses a running job at its lead's next safe point: the lead's next tool
   * call is refused with `reason`, and when its turn ends the job waits for
   * an answer (`job.question` with `reason` as the question, unless the lead
   * asked one itself), keeping its branch and working tree. Answered with
   * `done` once the pause is set; a job that is not running ignores it.
   */
  | {
      jobId: string;
      reason: string;
      requestId: string;
      type: 'job.pause';
    }
  /**
   * Hands the lead of an unfinished job more information without stopping
   * it: the lead gets `text` at the end of its next own tool call, or with
   * the prompt of its next turn when the current one ends first, as when it
   * waits for an answer or a usage limit. Answered with `done` once the
   * runner has stored it, and the runner reports `job.supplement` when the
   * lead got it; a job that has ended, or that this runner does not have,
   * is refused with `job_finished`.
   */
  | {
      jobId: string;
      requestId: string;
      supplementId: string;
      text: string;
      type: 'job.supplement';
    }
  | {
      jobId: string;
      offset?: number;
      path?: string;
      requestId: string;
      type: 'job.diff';
    }
  /**
   * Starts a login relayed through the owner's DM. `gh` takes only `login`
   * (the device flow) and is refused with `login_running` while any
   * `gh auth login` waits on the runner, also one a lead started.
   */
  | {
      /**
       * `gateway` clears a gateway-host runner's own Claude login, so its
       * jobs follow the gateway's login again; answered with `done`.
       */
      method: 'api-key' | 'gateway' | 'login' | 'token';
      requestId: string;
      tool: RunnerLoginTool;
      type: 'login.start';
    }
  /** Ends the running `gh` login; refused with `no_login` when none runs. */
  | { requestId: string; tool: 'gh'; type: 'login.cancel' }
  /**
   * Lists the pull requests of `branch` in any state with the runner's `gh`
   * login (`gh pr list --head`); answered with `pr.found`.
   */
  | { branch: string; repo: string; requestId: string; type: 'pr.find' }
  | { code: string; loginId: string; requestId: string; type: 'login.answer' }
  | { git: GitIdentity; requestId: string; type: 'runner.git' }
  /**
   * Runs one command on another host over ssh with the runner's work key,
   * where query jobs run, without a lead; answered with `exec.result`.
   */
  | {
      command: string;
      destination: string;
      port?: number;
      requestId: string;
      timeoutMs: number;
      type: 'runner.exec';
    };

/** Parses one frame; returns undefined for anything that is not a typed object. */
export function parseFrame<T extends { type: string }>(
  data: string,
): T | undefined {
  try {
    const value: unknown = JSON.parse(data);
    return value !== null &&
      typeof value === 'object' &&
      typeof (value as { type?: unknown }).type === 'string'
      ? (value as T)
      : undefined;
  } catch {
    return undefined;
  }
}
