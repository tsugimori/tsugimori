import type { Config } from '@tsugimori/config';
import type { JobRecord, RunnerJobRequest } from '@tsugimori/plugin-sdk';
import type { RunnerRecord, Store } from '@tsugimori/storage';
import type { Tracer } from '@tsugimori/trace';

import { isFinalJobStatus, plainSetupText } from '@tsugimori/plugin-sdk';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type { Logger } from './hooks.ts';
import type {
  RunnerJobResultMessage,
  RunnerMessage,
  RunnerTool,
} from './runner-protocol.ts';
import type { RunnerHub } from './runners.ts';

import { describeError } from './errors.ts';
import { runnerJobProvider, shortJobId } from './jobs.ts';
import {
  forgeOf,
  ghDeviceCodeMs,
  githubRepo,
  runnerGhProtocol,
} from './runner-protocol.ts';
import { RunnerRequestError } from './runners.ts';
import { systemMessages } from './system-messages.ts';

/**
 * The gateway host's `gh` token (`gh auth token --hostname github.com`),
 * which reads the keyring or `hosts.yml` of the gateway's user.
 */
export async function hostGhToken() {
  const { stdout } = await promisify(execFile)(
    'gh',
    ['auth', 'token', '--hostname', 'github.com'],
    {
      timeout: 15_000,
      env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
    },
  );
  return stdout.trim();
}

/** A button under an owner DM that runs `/setup <args>` for the owner. */
export interface OwnerButton {
  args: string;
  label: string;
}

type Hub = Pick<
  RunnerHub,
  | 'cancelGhLogin'
  | 'capabilities'
  | 'findPullRequests'
  | 'protocol'
  | 'startGhLogin'
  | 'startJob'
>;

interface Dependencies {
  config(): Config;
  /** `gh auth token --hostname github.com` on the gateway host; throws when it fails. */
  hostToken(): Promise<string>;
  hub: Hub;
  log: Logger;
  /** Sends a private message to the owner's DM, with buttons where the platform has them. */
  notify(text: string, target: string, buttons?: OwnerButton[]): Promise<void>;
  now?(): number;
  redact(text: string): string;
  /** When this gateway process started. */
  startedAt: number;
  store: Store;
  trace: Tracer;
}

/** How asking a runner for a `gh` login went. */
export type GhLoginStart =
  | 'logged_in'
  | 'needs_update'
  | 'not_installed'
  | 'offline'
  | 'running'
  | 'started';

/**
 * Jobs that ended without a pull request this long before a lost login
 * round may be listed when the gateway no longer knows the round.
 */
const lostRoundWindowMs = 24 * 60 * 60_000;
/** A second success report within this time continues nothing again. */
const successDedupMs = 60_000;

const continuePrompt = (branch: string, base: string) =>
  `The runner is now logged in to \`gh\`. Finish the delivery of this requirement: open the pull request from \`${branch}\` into \`${base}\` as delivery mode \`pr\` says, and do what the requirement asks for delivery after that, such as merging it. When a pull request for \`${branch}\` already exists or the branch is already merged, open none and report that. Change the code only when a rebase onto the current base needs it.`;

/**
 * The `gh` credentials of runner jobs (docs/runners.md, Credentials): the
 * gateway host's token for the `pr` jobs of runners with `shareHostGh` on,
 * the runner's own login, else a device flow relayed to the owner's DM.
 *
 * A login round starts with the first `gh` login the gateway asks a runner
 * for and lasts until a login succeeds or the owner cancels it. `pr` jobs
 * that end without a pull request while it lasts are recorded in it; when a
 * login succeeds, the gateway continues them to open their pull requests,
 * skipping a branch that already has one. Rounds live in memory only.
 */
export class RunnerGh {
  readonly #deps: Dependencies;
  readonly #rounds = new Map<string, Set<string>>();
  /** Runners whose `gh` login the gateway started and that has not ended. */
  readonly #pending = new Set<string>();
  readonly #succeededAt = new Map<string, number>();

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  #now() {
    return this.#deps.now?.() ?? Date.now();
  }

  #m() {
    return systemMessages(this.#deps.config().locale);
  }

  /** Whether the runner's `pr` jobs get the gateway host's `gh` token. */
  sharesHostGh(runnerId: string) {
    return this.#deps.config().runners?.[runnerId]?.shareHostGh === true;
  }

  /** The gateway host's token, or undefined when `gh` has none or fails. */
  async #hostToken(runnerId: string) {
    try {
      const token = (await this.#deps.hostToken()).trim();
      this.#deps.trace.record('runner.host_gh_token', {
        runnerId,
        ok: Boolean(token),
      });
      return token || undefined;
    } catch (error) {
      const detail = describeError(error, this.#deps.redact);
      this.#deps.trace.record(
        'runner.host_gh_token',
        { runnerId, ok: false, error: detail },
        0,
        'error',
      );
      this.#deps.log({
        level: 'warn',
        event: 'runner.host_gh_token_failed',
        runnerId,
        error: detail,
      });
      return undefined;
    }
  }

  /**
   * The `GH_TOKEN` of a job: the gateway host's token for a `pr` job on a
   * GitHub repository when the runner shares the host's `gh`; else none.
   */
  async jobToken(runnerId: string, request: RunnerJobRequest) {
    if (
      request.query ||
      request.delivery !== 'pr' ||
      forgeOf(request.repo) !== 'github' ||
      !this.sharesHostGh(runnerId)
    )
      return;
    return this.#hostToken(runnerId);
  }

  /**
   * Checks the `gh` credentials of a new `pr` job on a GitHub repository:
   * the host's token when shared, then the runner's own login, else starts a
   * device flow. Returns the note for the model, or undefined when the job
   * has a credential.
   */
  async prepareJob(runnerId: string, repo: null | string) {
    if (forgeOf(repo) !== 'github') return;
    const capabilities = this.#deps.hub.capabilities(runnerId);
    if (this.sharesHostGh(runnerId) && (await this.#hostToken(runnerId)))
      return;
    if (!capabilities?.tools.includes('gh')) return;
    if (capabilities.loggedInTools.includes('gh')) return;
    const m = this.#m().jobs;
    const protocol = this.#deps.hub.protocol(runnerId);
    if (protocol === undefined || protocol < runnerGhProtocol)
      return m.prNotLoggedIn('gh', runnerId);
    // The job.start reply does not wait for the runner: the login starts
    // in the background, and the DM tells the owner how it went.
    void this.login(runnerId, 'job').catch(async (error: unknown) => {
      const detail = describeError(error, this.#deps.redact);
      this.#deps.log({
        level: 'warn',
        event: 'runner.gh_login_start_failed',
        runnerId,
        error: detail,
      });
      await this.#deps
        .notify(
          this.#m().runners.gh.failed(
            runnerId,
            error instanceof Error ? error.message : String(error),
          ),
          `runner/${runnerId}`,
        )
        .catch(() => {});
    });
    return m.prGhLogin(runnerId);
  }

  /**
   * Asks the runner for a `gh` device flow unless one already waits there,
   * also one a lead started (the runner refuses with `login_running`).
   * Never replaces a login the runner already has.
   */
  async login(
    runnerId: string,
    reason: 'command' | 'job',
  ): Promise<GhLoginStart> {
    const { hub } = this.#deps;
    const protocol = hub.protocol(runnerId);
    if (protocol === undefined) return 'offline';
    if (protocol < runnerGhProtocol) return 'needs_update';
    const capabilities = hub.capabilities(runnerId);
    if (!capabilities?.tools.includes('gh')) return 'not_installed';
    if (capabilities.loggedInTools.includes('gh')) return 'logged_in';
    if (this.#pending.has(runnerId)) return 'running';
    this.#pending.add(runnerId);
    if (!this.#rounds.has(runnerId)) this.#rounds.set(runnerId, new Set());
    try {
      await hub.startGhLogin(runnerId);
    } catch (error) {
      this.#pending.delete(runnerId);
      if (error instanceof RunnerRequestError && error.code === 'login_running')
        return 'running';
      throw error;
    }
    this.#deps.trace.record('runner.gh_login_start', { runnerId, reason });
    return 'started';
  }

  /**
   * After a runner's first connection, asks the owner in the DM whether to
   * log its `gh` in now, with buttons for `/setup login <runner> gh` and for
   * skipping. Only when the runner has `gh` where jobs run (for a container
   * backend the one chosen at setup, for `host` the one on the PATH), `gh`
   * is not logged in with the jobs' environment, such as by `GH_TOKEN` in
   * `runner.env`, and the runner can run the device flow.
   */
  async offerLogin(runnerId: string) {
    const { hub } = this.#deps;
    const protocol = hub.protocol(runnerId);
    const capabilities = hub.capabilities(runnerId);
    if (
      protocol === undefined ||
      protocol < runnerGhProtocol ||
      !capabilities?.tools.includes('gh') ||
      capabilities.loggedInTools.includes('gh')
    )
      return false;
    const m = this.#m().runners.gh;
    this.#deps.trace.record('runner.gh_login_offer', { runnerId });
    await this.#deps.notify(m.offer(runnerId), `runner/${runnerId}`, [
      { label: m.loginButton, args: `login ${runnerId} gh` },
      { label: m.skipButton, args: `login ${runnerId} gh skip` },
    ]);
    return true;
  }

  /** Ends the runner's running `gh` login; false when none runs. */
  async cancel(runnerId: string) {
    try {
      await this.#deps.hub.cancelGhLogin(runnerId);
      return true;
    } catch (error) {
      if (error instanceof RunnerRequestError && error.code === 'no_login') {
        this.#pending.delete(runnerId);
        return false;
      }
      throw error;
    }
  }

  /** DMs the owner the steps, the link and the code, with a cancel button. */
  async prompt(
    runner: RunnerRecord,
    prompt: Extract<RunnerMessage, { type: 'login.prompt' }>,
  ) {
    const m = this.#m().runners.gh;
    const minutes = Math.max(
      1,
      Math.round(
        (prompt.expiresAt > this.#now()
          ? prompt.expiresAt - this.#now()
          : ghDeviceCodeMs) / 60_000,
      ),
    );
    await this.#deps.notify(
      m.prompt(runner.id, prompt.url, prompt.userCode ?? '—', minutes),
      `runner/${runner.id}`,
      [{ label: m.cancelButton, args: `login ${runner.id} gh cancel` }],
    );
  }

  /** Tells the owner how a `gh` login ended and continues the round on success. */
  async result(
    runner: RunnerRecord,
    result: Extract<RunnerMessage, { type: 'login.result' }>,
  ) {
    const m = this.#m().runners.gh;
    const target = `runner/${runner.id}`;
    this.#pending.delete(runner.id);
    if (result.ok) {
      await this.#deps.notify(m.done(runner.id), target);
      await this.#succeeded(runner.id);
      return;
    }
    switch (result.error?.code) {
      case 'login_cancelled':
        this.#rounds.delete(runner.id);
        await this.#deps.notify(m.cancelled(runner.id), target);
        return;
      case 'login_expired':
        await this.#deps.notify(m.expired(runner.id), target, [
          { label: m.regenerateButton, args: `login ${runner.id} gh` },
        ]);
        return;
      default:
        await this.#deps.notify(
          m.failed(
            runner.id,
            this.#deps.redact(
              result.error?.detail ?? result.error?.message ?? '—',
            ),
          ),
          target,
        );
    }
  }

  /**
   * A runner reported new tool logins: `gh` logged in without a login the
   * gateway relayed, as after a lead's own `gh auth login`, also ends the
   * round.
   */
  async toolsChanged(
    runner: RunnerRecord,
    before: readonly RunnerTool[],
    after: readonly RunnerTool[],
  ) {
    if (before.includes('gh') || !after.includes('gh')) return;
    this.#pending.delete(runner.id);
    await this.#succeeded(runner.id);
  }

  /**
   * Records a `pr` job on a GitHub repository that ended after pushing its
   * branch without a pull request in its runner's login round, and returns
   * the note its report carries; undefined for any other job.
   */
  deliveryNote(job: JobRecord, result: RunnerJobResultMessage) {
    const runnerId = job.runnerId;
    const round = runnerId === null ? undefined : this.#rounds.get(runnerId);
    if (
      !round ||
      job.request?.delivery !== 'pr' ||
      job.request.query ||
      githubRepo(job.request.repo) === undefined ||
      !result.pushed ||
      result.delivery?.url ||
      result.delivery?.merged ||
      this.#deps.hub.capabilities(runnerId!)?.loggedInTools.includes('gh')
    )
      return;
    round.add(job.id);
    this.#deps.trace.record('runner.gh_round_job', {
      runnerId,
      jobId: job.id,
    });
    return plainSetupText(this.#m().jobs.ghRoundNote(runnerId!));
  }

  /** A finished `pr` job on GitHub that pushed its branch and opened no pull request. */
  #awaitsPullRequest(job: JobRecord) {
    const delivery = job.result?.delivery;
    return (
      job.provider === runnerJobProvider &&
      isFinalJobStatus(job.status) &&
      job.request?.delivery === 'pr' &&
      !job.request.query &&
      githubRepo(job.request.repo) !== undefined &&
      job.result?.pushed === true &&
      !delivery?.url &&
      !delivery?.merged
    );
  }

  async #succeeded(runnerId: string) {
    const last = this.#succeededAt.get(runnerId);
    const now = this.#now();
    if (last !== undefined && now - last < successDedupMs) return;
    this.#succeededAt.set(runnerId, now);
    const round = this.#rounds.get(runnerId);
    this.#rounds.delete(runnerId);
    if (!round) {
      await this.#roundLost(runnerId);
      return;
    }
    await this.#continueRound(runnerId, round);
  }

  /**
   * After a restart the gateway no longer knows the round: lists recent jobs
   * that ended before the restart without a pull request instead.
   */
  async #roundLost(runnerId: string) {
    const { store } = this.#deps;
    const since = this.#deps.startedAt - lostRoundWindowMs;
    const jobs = store
      .listRunnerJobs(200)
      .filter(
        (job) =>
          job.runnerId === runnerId &&
          this.#awaitsPullRequest(job) &&
          job.endedAt !== null &&
          job.endedAt < this.#deps.startedAt &&
          job.endedAt >= since,
      );
    if (!jobs.length) return;
    const lines = jobs.map(
      (job) =>
        `${shortJobId(job.id)} ${job.label}: ${job.result?.delivery?.compareUrl ?? job.branch ?? '—'}`,
    );
    this.#deps.trace.record('runner.gh_round_lost', {
      runnerId,
      jobs: jobs.length,
    });
    await this.#deps.notify(
      this.#m().runners.gh.roundLost(runnerId, lines),
      `runner/${runnerId}`,
    );
  }

  async #continueRound(runnerId: string, round: ReadonlySet<string>) {
    const { hub, store } = this.#deps;
    const m = this.#m().runners.gh;
    const target = `runner/${runnerId}`;
    const continued: string[] = [];
    for (const jobId of round) {
      const job = store.getJob(jobId);
      if (!job?.request || !this.#awaitsPullRequest(job)) continue;
      const short = shortJobId(job.id);
      const branch = job.branch ?? job.request.branch ?? '';
      let prs: { state: string; url: string }[];
      try {
        prs = await hub.findPullRequests(
          runnerId,
          githubRepo(job.request.repo)!,
          branch,
        );
      } catch (error) {
        const detail = describeError(error, this.#deps.redact);
        this.#deps.log({
          level: 'warn',
          event: 'runner.gh_pr_check_failed',
          runnerId,
          jobId,
          error: detail,
        });
        await this.#deps.notify(m.checkFailed(short, detail), target);
        continue;
      }
      if (prs.length) {
        const [pr] = prs as [{ state: string; url: string }];
        this.#deps.trace.record('runner.gh_round_skip', {
          runnerId,
          jobId,
          state: pr.state,
        });
        await this.#deps.notify(
          m.skipped(short, branch, pr.url, pr.state),
          target,
        );
        continue;
      }
      try {
        const next = this.#continue(job, branch);
        continued.push(`${short} → ${shortJobId(next.id)} ${job.label}`);
      } catch (error) {
        const detail = describeError(error, this.#deps.redact);
        this.#deps.log({
          level: 'warn',
          event: 'runner.gh_continue_failed',
          runnerId,
          jobId,
          error: detail,
        });
        await this.#deps.notify(m.continueFailed(short, detail), target);
      }
    }
    this.#deps.trace.record('runner.gh_round_continue', {
      runnerId,
      jobs: round.size,
      continued: continued.length,
    });
    if (continued.length)
      await this.#deps.notify(m.continued(runnerId, continued), target);
  }

  /** Starts a job that continues `job`'s lead to open its pull request. */
  #continue(job: JobRecord, branch: string) {
    const request = job.request!;
    const busy = this.#deps.store
      .activeRunnerJobs(job.runnerId ?? '')
      .find(
        (other) =>
          other.request?.branch === branch &&
          other.request.repo === request.repo,
      );
    if (busy)
      throw new Error(
        `Job ${shortJobId(busy.id)} already works on branch ${branch}`,
      );
    return this.#deps.hub.startJob(
      {
        chat: { adapterId: job.adapterId, chatId: job.chatId },
        ...(job.taskId !== null && { taskId: job.taskId }),
        userId: job.userId,
      },
      {
        label: job.label,
        request: {
          ...request,
          prompt: continuePrompt(branch, request.base),
          continue: {
            jobId: job.id,
            branch: job.branch ?? request.branch,
            sessionId: job.sessionId,
          },
        },
        runnerId: job.runnerId,
        then: null,
        ticketId: job.ticketId,
        timeoutMs: job.timeoutMs,
        threadId: job.threadId,
        display: job.display && {
          ...job.display,
          replyTo: null,
          progressMessageIds: [],
        },
      },
    );
  }
}
