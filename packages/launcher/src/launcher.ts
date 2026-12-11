import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay, setImmediate } from 'node:timers/promises';

import type {
  CheckResult,
  UpdateHealthFailure,
  UpdateProposal,
  UpdateReport,
  UpdateRollbackReason,
  UpdateStatus,
} from './protocol.ts';
import type { Slot, SwitchState } from './state.ts';

import { exitReason, Gateway } from './gateway.ts';
import {
  backupDatabase,
  BuildFailure,
  pruneUpdateBackups,
  Releases,
  restoreDatabase,
  saveFailedDatabase,
} from './releases.ts';
import {
  activate,
  atomicWrite,
  currentSlot,
  errorDetail,
  errorMessage,
  readOptional,
  readSwitch,
} from './state.ts';

interface Options {
  app: string;
  branch: string;
  remote: string;
  root: string;
  signal: AbortSignal;
  workspace: string;
}

interface ProposedUpdate extends UpdateProposal {
  id: string;
  requesterTask?: string;
}

type PendingApproval = ProposedUpdate & { expiresAt: number };
type ApprovedUpdate = ProposedUpdate & { automatic: boolean };
type DeployFailure = Extract<
  UpdateReport,
  { kind: 'built_revision_changed' | 'deploy_failed' }
>;

const defaultTiming = {
  approvalPoll: 2_000,
  checkMinute: 60_000,
  idle: 30 * 60_000,
  idlePoll: 30_000,
  health: 120_000,
  healthPoll: 2_000,
  resumeRetry: 1_000,
};
const resumeAttempts = 6;

export class Launcher {
  readonly #options: Options;
  readonly #timing;
  readonly #releases: Releases;
  readonly #switchFile: string;
  readonly #exit = Promise.withResolvers<number>();
  #gateway!: Gateway;
  #slot!: Slot;
  #latest: string | undefined;
  #sha!: string;
  #recovering = true;
  #job?: Promise<void>;
  #checkQueued = false;
  #checkTimer?: NodeJS.Timeout;
  #approvalTimer?: NodeJS.Timeout;
  #pending?: PendingApproval;
  #attemptedApproval?: string;
  #built?: { sha: string; slot: Slot };
  /** Tasks that asked for a check during the running job, before it had an approval. */
  #requesters: string[] = [];
  /** The approval the running job builds, awaits, or deploys. */
  #updating?: string;

  constructor(options: Options, timing = defaultTiming) {
    this.#options = options;
    this.#timing = timing;
    this.#releases = new Releases(
      options.app,
      options.workspace,
      options.remote,
      options.branch,
      options.signal,
    );
    this.#switchFile = join(options.app, 'switch.json');
  }

  async run() {
    const { app, root, signal, workspace } = this.#options;
    const stopped = () => this.#exit.resolve(0);
    signal.addEventListener('abort', stopped, { once: true });
    try {
      this.#slot = await currentSlot(app);
      const slot = join(app, 'slots', this.#slot);
      const hash = async (path: string) =>
        createHash('sha256')
          .update(await readFile(path))
          .digest('hex');
      const [sha, installed, expected, source] = await Promise.all([
        this.#releases.revision(this.#slot),
        hash(join(root, 'bootloader.mjs')),
        hash(join(slot, 'packages/launcher/bootloader.mjs')),
        this.#releases.source(),
      ]);
      signal.throwIfAborted();
      this.#sha = sha;
      this.#gateway = new Gateway(
        slot,
        workspace,
        {
          sha,
          bootloaderOutdated: installed !== expected,
          source,
        },
        {
          bootCheck: ({ checkMinutes }) => {
            this.#scheduleChecks(checkMinutes);
            return this.#bootCheck();
          },
          check: async ({ requesterTask }) => this.#check(requesterTask),
          scheduleChecks: ({ checkMinutes }) =>
            this.#scheduleChecks(checkMinutes),
        },
      );
      this.#gateway.onExit = (exit) => {
        this.#log('gateway.exited', { ...exit, reason: exitReason(exit) });
        if (!exit.planned && !this.#recovering)
          this.#gateway.restartAfterExit();
      };
      await this.#start();
      return await this.#exit.promise;
    } finally {
      clearTimeout(this.#checkTimer);
      clearTimeout(this.#approvalTimer);
      signal.removeEventListener('abort', stopped);
      await this.#gateway?.shutdown();
      await this.#job;
    }
  }

  async #start() {
    const state = await readSwitch(this.#switchFile).catch(
      async (error: unknown) => {
        if (!(error instanceof SyntaxError)) throw error;
        this.#log('update.invalid_switch', { reason: errorDetail(error) });
        await rm(this.#switchFile, { force: true });
      },
    );
    this.#options.signal.throwIfAborted();
    if (state?.phase === 'switching' && state.to === this.#slot) {
      const healthFailure = await this.#startAndCheck(state.toSha);
      if (healthFailure) {
        const reason = {
          kind: 'health_failed',
          failure: healthFailure,
        } as const;
        await this.#gateway.stop();
        this.#options.signal.throwIfAborted();
        await this.#restore(state, reason);
        await this.#save({ ...state, phase: 'rolling_back', healthFailure });
        await activate(this.#options.app, state.from);
        this.#log('update.rollback', {
          from: state.toSha,
          to: state.fromSha,
          reason,
        });
        this.#exit.resolve(75);
        return;
      }
      this.#log('update.switched', {
        from: state.fromSha,
        to: state.toSha,
        slot: this.#slot,
      });
      await this.#finish(state.from, state.approvalId, {
        kind: 'updated',
        sha: state.toSha,
      });
    } else if (state?.phase === 'rolling_back' && state.from === this.#slot) {
      const reason: UpdateRollbackReason = state.healthFailure
        ? { kind: 'health_failed', failure: state.healthFailure }
        : { kind: 'launcher_failed', detail: state.reason };
      if (!(await this.#failed(state.toSha)))
        await this.#restore(state, reason);
      const failure = await this.#startAndCheck(state.fromSha);
      if (failure) {
        this.#log('update.rollback_failed', {
          sha: state.fromSha,
          reason: failure,
        });
        await this.#report(
          { kind: 'rollback_unhealthy', failure },
          undefined,
          state.approvalId,
        );
        await rm(this.#switchFile, { force: true });
      } else {
        await this.#finish(state.to, state.approvalId, {
          kind: 'rolled_back',
          sha: state.fromSha,
          reason,
        });
      }
    } else if (state) {
      this.#log('update.invalid_switch', {
        phase: state.phase,
        slot: this.#slot,
      });
      await rm(this.#switchFile, { force: true });
    }
    this.#recovering = false;
    if (this.#gateway.current) {
      await this.#resume();
    } else {
      this.#gateway.start();
    }
    if (this.#checkQueued) {
      this.#checkQueued = false;
      this.#check();
    }
  }

  async #finish(slot: Slot, approvalId: string, report: UpdateReport) {
    await rm(this.#switchFile, { force: true });
    try {
      await this.#releases.clean(slot);
    } catch (error) {
      this.#log('update.clean_failed', { slot, reason: errorDetail(error) });
    }
    try {
      const removed = await pruneUpdateBackups(
        join(this.#options.workspace, 'data', 'backups'),
      );
      if (removed.length) this.#log('update.backups_pruned', { removed });
    } catch (error) {
      this.#log('update.prune_failed', { reason: errorDetail(error) });
    }
    await this.#report(report, undefined, approvalId);
  }

  async #restore(state: SwitchState, reason: UpdateRollbackReason) {
    await saveFailedDatabase(
      state.database,
      join(dirname(state.backup), 'failed.db'),
    );
    await restoreDatabase(state.database, state.backup);
    await this.#markFailed(state.toSha, reason);
  }

  async #markFailed(
    sha: string,
    reason:
      | UpdateRollbackReason
      | DeployFailure
      | Extract<UpdateReport, { kind: 'build_failed' }>,
  ) {
    const failed = join(this.#options.app, 'failed');
    await mkdir(failed, { recursive: true, mode: 0o700 });
    await atomicWrite(join(failed, sha), JSON.stringify(reason));
  }

  #failed(sha: string) {
    return readOptional(() => stat(join(this.#options.app, 'failed', sha)));
  }

  #save(state: SwitchState) {
    return atomicWrite(this.#switchFile, JSON.stringify(state));
  }

  #log(event: string, fields: Record<string, unknown>) {
    console.log(JSON.stringify({ event, ...fields }));
  }

  /**
   * Ends the gateway's startup or drain hold. Retries with capped backoff until
   * that gateway process acknowledges or goes away; the gateway also releases
   * the hold itself after a timeout and tells the owner.
   */
  async #resume() {
    const session = this.#gateway.current;
    const { signal } = this.#options;
    const gone = () => signal.aborted || this.#gateway.current !== session;
    for (let attempt = 1; session && !gone(); attempt++) {
      try {
        await this.#gateway.request('resume', undefined, this.#timeout());
        if (attempt > 1) this.#log('update.resumed', { attempt });
        return;
      } catch (error) {
        if (gone()) return;
        const gaveUp = attempt >= resumeAttempts;
        this.#log('update.resume_failed', {
          attempt,
          gaveUp,
          reason: errorDetail(error),
        });
        if (gaveUp) return;
      }
      await delay(
        Math.min(this.#timing.resumeRetry * 2 ** (attempt - 1), 30_000),
        undefined,
        { signal },
      ).catch(() => {});
    }
  }

  async #startAndCheck(sha: string): Promise<UpdateHealthFailure | undefined> {
    const running = this.#gateway.start();
    const exited = new AbortController();
    void running.exited.then((exit) =>
      exited.abort(new Error(exitReason(exit))),
    );
    const signal = AbortSignal.any([this.#options.signal, exited.signal]);
    const deadline = Date.now() + this.#timing.health;
    let reason: UpdateHealthFailure = { kind: 'timed_out' };
    try {
      while (Date.now() < deadline) {
        const remaining = deadline - Date.now();
        const timeout = AbortSignal.timeout(
          Math.max(1, Math.min(5_000, remaining)),
        );
        try {
          const status = await this.#gateway.request(
            'status',
            undefined,
            AbortSignal.any([signal, timeout]),
          );
          const failure = healthFailure(sha, status);
          if (!failure && Date.now() <= deadline && !signal.aborted) return;
          if (failure) reason = failure;
        } catch (error) {
          // A request cut short by the end of the window says nothing new, so
          // the gateway's last answer stays the reported failure.
          const cutByWindow = timeout.aborted && remaining <= 5_000;
          if (!cutByWindow || reason.kind === 'timed_out')
            reason = { kind: 'gateway_error', detail: errorMessage(error) };
        }
        await delay(
          Math.min(this.#timing.healthPoll, Math.max(0, deadline - Date.now())),
          undefined,
          { signal },
        );
      }
    } catch {
      this.#options.signal.throwIfAborted();
      reason = {
        kind: 'gateway_error',
        detail: errorMessage(exited.signal.reason),
      };
    }
    return { ...reason, logTail: this.#gateway.logs || undefined };
  }

  #run(work: () => Promise<void>) {
    clearTimeout(this.#approvalTimer);
    this.#job = work()
      .catch((error: unknown) => {
        if (!this.#options.signal.aborted)
          this.#log('update.error', { reason: errorDetail(error) });
      })
      .finally(() => {
        this.#job = undefined;
        this.#requesters = [];
        this.#updating = undefined;
        if (this.#recovering || this.#options.signal.aborted) return;
        if (this.#checkQueued) {
          this.#checkQueued = false;
          this.#check();
        } else if (this.#pending) {
          this.#approvalTimer = setTimeout(
            () => this.#run(() => this.#awaitApproval()),
            this.#timing.approvalPoll,
          ).unref();
        }
      });
  }

  #scheduleChecks(minutes: number) {
    clearTimeout(this.#checkTimer);
    const interval = minutes * this.#timing.checkMinute;
    const schedule = (deadline: number) => {
      this.#checkTimer = setTimeout(
        () => {
          if (Date.now() < deadline) return schedule(deadline);
          this.#check();
          schedule(Date.now() + interval);
        },
        Math.min(deadline - Date.now(), 2_147_483_647),
      ).unref();
    };
    schedule(Date.now() + interval);
  }

  async #bootCheck(): Promise<{ update?: UpdateProposal }> {
    if (this.#recovering || this.#options.signal.aborted) return {};
    await this.#gateway.request('resume', undefined, this.#timeout());
    if (this.#job) return {};
    const response = Promise.withResolvers<{ update?: UpdateProposal }>();
    const session = this.#gateway.current;
    this.#run(async () => {
      try {
        const update = await this.#findUpdate();
        response.resolve(update ? { update } : {});
        await setImmediate();
        if (update && this.#gateway.current === session)
          await this.#propose(update, { boot: true });
      } finally {
        response.resolve({});
      }
    });
    return response.promise;
  }

  /** Starts a check and resolves with the latest revision once it is known. */
  #check(requesterTask?: string): Promise<CheckResult> {
    if (this.#options.signal.aborted)
      return Promise.resolve({ status: 'busy', latest: this.#latest });
    if (this.#recovering || this.#job) {
      // The busy result tells the agent, so its chat gets no separate notice.
      if (requesterTask) {
        // A chat that asks while an update runs is woken with its result too.
        if (this.#updating) this.#watch(this.#updating, [requesterTask]);
        else if (this.#job) this.#requesters.push(requesterTask);
      } else this.#checkQueued = true;
      return Promise.resolve({ status: 'busy', latest: this.#latest });
    }
    const result = Promise.withResolvers<CheckResult>();
    if (requesterTask) this.#requesters.push(requesterTask);
    let answered = false;
    this.#run(async () => {
      try {
        const update = await this.#findUpdate(requesterTask, (latest) => {
          answered = true;
          result.resolve({ status: 'checked', latest });
        });
        if (update) await this.#propose(update, { requesterTask });
      } catch (error) {
        const detail = errorMessage(error);
        result.resolve({ status: 'failed', detail, latest: this.#latest });
        // A failure before the answer is in the failed result; a later one is news to the chat.
        if (answered)
          await this.#report({ kind: 'check_failed', detail }, requesterTask);
        throw error;
      }
    });
    return result.promise;
  }

  async #findUpdate(
    requesterTask?: string,
    found?: (latest: string) => void,
  ): Promise<UpdateProposal | undefined> {
    const from = this.#sha;
    const to = await this.#releases.latest();
    this.#latest = to;
    found?.(to);
    if (from === to) {
      // The result's latest revision equals the running one, which tells the agent.
      this.#log('update.check', { from, to, result: 'up to date' });
    } else if (await this.#failed(to)) {
      this.#log('update.check', { from, to, result: 'previously failed' });
      await this.#report({ kind: 'previously_failed', sha: to }, requesterTask);
    } else {
      this.#log('update.check', { from, to, result: 'update available' });
      return this.#releases.describe(from, to);
    }
  }

  async #report(
    report: UpdateReport,
    requesterTask?: string,
    approvalId?: string,
  ) {
    if ((!requesterTask && !approvalId) || this.#options.signal.aborted) return;
    await this.#gateway
      .request(
        'report',
        { requesterTask, report, approvalId },
        this.#timeout(30_000),
      )
      .catch((error: unknown) =>
        this.#log('update.report_failed', { reason: errorDetail(error) }),
      );
  }

  /** Tells the gateway which chats asked for this update; never holds the update up. */
  #watch(approvalId: string, requesterTasks: string[]) {
    if (!requesterTasks.length || this.#options.signal.aborted) return;
    void this.#gateway
      .request('watch', { approvalId, requesterTasks }, this.#timeout(30_000))
      .catch((error: unknown) => {
        if (!this.#options.signal.aborted)
          this.#log('update.watch_failed', {
            approvalId,
            reason: errorDetail(error),
          });
      });
  }

  #timeout(ms = 5_000) {
    return AbortSignal.any([this.#options.signal, AbortSignal.timeout(ms)]);
  }

  async #propose(
    update: UpdateProposal,
    { boot = false, requesterTask }: { boot?: boolean; requesterTask?: string },
  ) {
    const decision = await this.#gateway.request(
      'propose',
      { ...update, boot },
      this.#timeout(120_000),
    );
    if (decision.status === 'skipped') {
      this.#pending = undefined;
      return;
    }
    const { id } = decision;
    this.#updating = id;
    this.#watch(id, this.#requesters.splice(0));
    if (decision.status === 'pending') {
      void this.#report(
        { kind: 'awaiting_approval', sha: update.to },
        requesterTask,
      );
      if (this.#pending?.id === id) return;
      this.#log('update.approval_requested', {
        from: update.from,
        to: update.to,
        approvalId: id,
      });
    }
    this.#pending = undefined;
    if (id === this.#attemptedApproval) return;
    const slot = this.#slot === 'a' ? 'b' : 'a';
    try {
      await this.#build(slot, update.to);
    } catch (error) {
      if (!(error instanceof BuildFailure)) throw error;
      if (this.#options.signal.aborted) return;
      this.#attemptedApproval = id;
      this.#log('update.build_failed', {
        from: update.from,
        to: update.to,
        step: error.step,
        logTail: error.tail,
      });
      const failure = {
        kind: 'build_failed',
        step: error.step,
        detail: error.summary,
      } as const;
      if (decision.status === 'approved' && decision.automatic)
        await this.#markFailed(update.to, failure);
      // The report ends the attempt; the gateway closes a still-pending card.
      await this.#report(failure, undefined, id);
      return;
    }
    if (decision.status === 'approved') {
      this.#attemptedApproval = id;
      await this.#drain(
        { ...update, id, requesterTask, automatic: decision.automatic },
        slot,
      );
    } else {
      this.#pending = {
        ...update,
        id,
        requesterTask,
        expiresAt: decision.expiresAt,
      };
      await this.#awaitApproval();
    }
  }

  async #build(slot: Slot, sha: string) {
    if (
      this.#built?.slot === slot &&
      this.#built.sha === sha &&
      (await this.#releases.revision(slot)) === sha
    )
      return;
    this.#built = undefined;
    const { checkReused, notesError, runtimesError } =
      await this.#releases.build(slot, sha);
    this.#log('update.built', {
      slot,
      sha,
      check: checkReused ? 'reused' : 'ran',
      ...(notesError && { notesError }),
    });
    if (runtimesError)
      this.#log('update.runtimes_failed', {
        slot,
        sha,
        logTail: runtimesError,
      });
    this.#built = { slot, sha };
  }

  async #awaitApproval() {
    const pending = this.#pending;
    if (!pending) return;
    this.#updating = pending.id;
    const decision = await this.#gateway
      .request('approval', { id: pending.id }, this.#timeout())
      .catch((error: unknown) => {
        if (!this.#options.signal.aborted)
          this.#log('update.approval_poll_failed', {
            approvalId: pending.id,
            reason: errorDetail(error),
          });
        return undefined;
      });
    if (decision?.status === 'approved') {
      this.#pending = undefined;
      this.#attemptedApproval = pending.id;
      const slot = this.#slot === 'a' ? 'b' : 'a';
      await this.#drain({ ...pending, automatic: decision.automatic }, slot);
    } else if (
      decision?.status === 'ended' ||
      Date.now() >= pending.expiresAt
    ) {
      this.#pending = undefined;
    }
  }

  async #drain(pending: ApprovedUpdate, slot: Slot) {
    const deadline = Date.now() + this.#timing.idle;
    const { app, signal } = this.#options;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      if (
        (await currentSlot(app)) !== this.#slot ||
        (await this.#releases.revision(this.#slot)) !== pending.from
      ) {
        await this.#report(
          { kind: 'revision_changed' },
          pending.requesterTask,
          pending.id,
        );
        return;
      }
      const result = await this.#gateway
        .request(
          'drain',
          { id: pending.id, sha: pending.from },
          this.#timeout(),
        )
        .catch((error: unknown) => {
          this.#log('update.drain_failed', {
            approvalId: pending.id,
            reason: errorDetail(error),
          });
          return undefined;
        });
      if (result && 'database' in result) {
        try {
          const failure = await this.#deploy(
            pending,
            slot,
            result.database,
          ).catch((error: unknown): DeployFailure => {
            this.#log('update.deploy_failed', {
              approvalId: pending.id,
              step: 'switch',
              reason: errorDetail(error),
            });
            return {
              kind: 'deploy_failed',
              step: 'switch',
              detail: errorMessage(error),
            };
          });
          if (failure && !signal.aborted) {
            if (pending.automatic) await this.#markFailed(pending.to, failure);
            await this.#report(failure, undefined, pending.id);
          }
        } finally {
          if (this.#gateway.current) await this.#resume();
        }
        return;
      }
      await delay(
        Math.min(this.#timing.idlePoll, Math.max(0, deadline - Date.now())),
        undefined,
        { signal },
      );
    }
    this.#log('update.idle_timeout', { from: pending.from, to: pending.to });
    await this.#report(
      { kind: 'idle_timeout', minutes: this.#timing.idle / 60_000 },
      undefined,
      pending.id,
    );
  }

  async #deploy(
    pending: ApprovedUpdate,
    to: Slot,
    database: string,
  ): Promise<DeployFailure | undefined> {
    const { app, signal, workspace } = this.#options;
    signal.throwIfAborted();
    const built = await this.#releases.revision(to);
    if (built !== pending.to) {
      this.#log('update.built_revision_changed', {
        expected: pending.to,
        built,
      });
      return { kind: 'built_revision_changed' };
    }
    const state: SwitchState = {
      from: this.#slot,
      to,
      fromSha: pending.from,
      toSha: pending.to,
      approvalId: pending.id,
      database,
      phase: 'switching',
      deadline: Date.now() + 5 * 60_000,
      backup: join(workspace, 'data', 'backups', pending.id, 'before.db'),
    };
    await this.#save(state);
    let step: 'backup' | 'switch' = 'backup';
    try {
      await this.#gateway.stop();
      signal.throwIfAborted();
      await backupDatabase(database, state.backup);
      signal.throwIfAborted();
      step = 'switch';
      await activate(app, to);
    } catch (error) {
      await rm(this.#switchFile, { force: true });
      if (signal.aborted) return;
      this.#log('update.deploy_failed', {
        approvalId: pending.id,
        step,
        reason: errorDetail(error),
      });
      this.#gateway.start();
      const deadline = Date.now() + 30_000;
      while (!signal.aborted && Date.now() < deadline) {
        const ready = await this.#gateway
          .request('status', undefined, this.#timeout())
          .then(
            () => true,
            () => false,
          );
        if (ready) break;
        await delay(this.#timing.healthPoll, undefined, { signal });
      }
      return { kind: 'deploy_failed', step, detail: errorMessage(error) };
    }
    this.#recovering = true;
    this.#log('update.switching', { from: state.fromSha, to: state.toSha });
    this.#exit.resolve(75);
  }
}

function healthFailure(
  sha: string,
  status: UpdateStatus,
): UpdateHealthFailure | undefined {
  if (status.sha !== sha) return { kind: 'revision_mismatch', sha };
  if (!status.schemaMatches) return { kind: 'schema_mismatch' };
  const unattached = [
    ...status.platforms
      .filter(({ attached }) => !attached)
      .map(({ id }) => 'platform/' + id),
    ...status.agents
      .filter(({ attached }) => !attached)
      .map(({ id }) => 'agent/' + id),
  ];
  if (unattached.length)
    return { kind: 'unattached', detail: unattached.join(', ') };
}
