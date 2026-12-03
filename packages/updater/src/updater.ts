import { mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type {
  ApprovalState,
  DrainResult,
  UpdateNotice,
  UpdateProposal,
  UpdateStatus,
} from './local.ts';

import { atomicWrite, readOptional, readUpdateFile } from './local.ts';
import {
  backupDatabase,
  BuildFailure,
  errorMessage,
  Releases,
  restoreDatabase,
  saveFailedDatabase,
} from './releases.ts';

interface Gateway {
  approval(id: string): Promise<ApprovalState>;
  drain(id: string, sha: string): Promise<DrainResult>;
  propose(proposal: UpdateProposal): Promise<{ expiresAt: number; id: string }>;
  report(
    requesterTask: string | undefined,
    text: string,
    approvalId?: string,
  ): Promise<void>;
  resume(): Promise<void>;
  status(signal: AbortSignal): Promise<UpdateStatus>;
}

interface Service {
  active(signal: AbortSignal): Promise<boolean>;
  logs(): Promise<string>;
  start(signal?: AbortSignal): Promise<void>;
  stop(): Promise<void>;
}

interface Dependencies {
  backups: string;
  directory: string;
  gateway: Gateway;
  log(event: string, fields: Record<string, unknown>): void;
  releases: Pick<
    Releases,
    'activate' | 'build' | 'current' | 'describe' | 'latest' | 'retain'
  >;
  service: Service;
  timing?: {
    approvalPoll: number;
    health: number;
    healthPoll: number;
    idle: number;
    idlePoll: number;
  };
}

interface PendingApproval extends UpdateProposal {
  expiresAt: number;
  id: string;
}

interface Deployment extends PendingApproval {
  database: string;
  phase: 'backup' | 'deploy' | 'rollback' | 'rollback_failed';
  reason?: string;
}

const defaultTiming = {
  approvalPoll: 2_000,
  idle: 30 * 60_000,
  idlePoll: 30_000,
  health: 120_000,
  healthPoll: 2_000,
};

export class Updater {
  readonly #deps: Dependencies;
  readonly #clock;
  #job?: Promise<void>;
  #checkQueued = false;
  #lastFetched?: string;

  constructor(deps: Dependencies) {
    this.#deps = deps;
    this.#clock = deps.timing ?? defaultTiming;
  }

  #run(work: () => Promise<void>) {
    this.#job ??= work()
      .catch((error: unknown) => {
        this.#deps.log('update.error', { reason: errorMessage(error) });
      })
      .finally(() => {
        this.#job = undefined;
        if (this.#checkQueued) {
          this.#checkQueued = false;
          void this.check(undefined, this.#lastFetched);
        }
      });
    return this.#job;
  }

  check(requesterTask?: string, skipSha?: string) {
    if (this.#job) {
      if (requesterTask)
        void this.#report(
          requesterTask,
          'An update check is already in progress.',
        );
      else this.#checkQueued = true;
      return this.#job;
    }
    return this.#run(() =>
      this.#recover().then((recovered) => {
        if (!recovered) return this.#check(requesterTask, skipSha);
      }),
    );
  }

  recover() {
    return this.#run(async () => {
      await this.#recover();
    });
  }

  #file(name: string) {
    return join(this.#deps.directory, name + '.json');
  }

  async #check(requesterTask?: string, skipSha?: string) {
    const { releases, log, gateway } = this.#deps;
    let from: string | undefined;
    let to: string | undefined;
    try {
      from = await releases.current();
      to = await releases.latest();
      this.#lastFetched = to;
      if (from === to) {
        log('update.check', { from, to, result: 'up to date' });
        await this.#report(requesterTask, 'up to date');
        return;
      }
      if (skipSha === to) return;
      const failed = join(this.#deps.directory, 'failed', to);
      if (await readOptional(() => stat(failed))) {
        log('update.check', { from, to, result: 'previously failed' });
        await this.#report(
          requesterTask,
          'Update ' + to + ' previously failed health checks.',
        );
        return;
      }
      log('update.check', { from, to, result: 'update available' });
      await releases.build(to);
      await releases.retain(from, to);
      const proposal = {
        ...(await releases.describe(from, to)),
        requesterTask,
      };
      const { expiresAt, id } = await gateway.propose(proposal);
      const pending = { ...proposal, expiresAt, id };
      await atomicWrite(this.#file('approval'), JSON.stringify(pending));
      log('update.approval_requested', { from, to, approvalId: id });
      await this.#report(
        requesterTask,
        'Update ' + to + ' is awaiting owner approval.',
      );
      await this.#awaitApproval(pending);
    } catch (error) {
      const reason = errorMessage(error);
      if (error instanceof BuildFailure) {
        log('update.build_failed', {
          from,
          to,
          step: error.step,
          logTail: error.tail,
        });
      } else {
        log('update.error', { from, to, reason });
      }
      await this.#report(
        requesterTask,
        reason,
        undefined,
        error instanceof BuildFailure,
      );
    }
  }

  async #report(
    task: string | undefined,
    text: string,
    approvalId?: string,
    notifyOwner = false,
  ) {
    if (!task && !approvalId && !notifyOwner) return;
    await this.#deps.gateway
      .report(task, text, approvalId)
      .catch((error) =>
        this.#deps.log('update.report_failed', { reason: errorMessage(error) }),
      );
  }

  async #awaitApproval(pending: PendingApproval) {
    const { gateway, releases, log } = this.#deps;
    // The gateway persists decisions, so a gateway restart during review is harmless.
    for (;;) {
      const decision = await gateway
        .approval(pending.id)
        .catch(() => undefined);
      if (decision?.status === 'ended') break;
      if (decision?.status === 'approved') {
        const deadline = decision.decidedAt + this.#clock.idle;
        for (;;) {
          if (Date.now() >= deadline) {
            log('update.idle_timeout', { from: pending.from, to: pending.to });
            await this.#report(
              undefined,
              'Update stopped after waiting 30 minutes for the gateway to become idle.',
              pending.id,
            );
            break;
          }
          if ((await releases.current()) !== pending.from) {
            await this.#report(
              pending.requesterTask,
              'The deployed revision changed after approval.',
            );
            break;
          }
          const result = await gateway
            .drain(pending.id, pending.from)
            .catch(() => undefined);
          if (result && 'database' in result) {
            try {
              await this.#deploy({
                ...pending,
                database: result.database,
                phase: 'backup',
              });
            } finally {
              await gateway.resume().catch(() => {});
            }
            break;
          }
          await delay(
            Math.min(this.#clock.idlePoll, Math.max(0, deadline - Date.now())),
          );
        }
        break;
      }
      if (!decision && Date.now() >= pending.expiresAt) break;
      await delay(this.#clock.approvalPoll);
    }
    await rm(this.#file('approval'), { force: true });
  }

  async #save(state: Deployment) {
    await atomicWrite(this.#file('deployment'), JSON.stringify(state));
  }

  async #finish(state: Deployment, outcome: UpdateNotice['outcome']) {
    const notice: UpdateNotice = {
      approvalId: state.id,
      outcome,
      sha: outcome === 'deployed' ? state.to : state.from,
      reason: outcome === 'rolled_back' ? state.reason : undefined,
    };
    await atomicWrite(this.#file('notice'), JSON.stringify(notice));
    await rm(this.#file('approval'), { force: true });
    await rm(this.#file('deployment'), { force: true });
  }

  async #deploy(state: Deployment) {
    const { service, releases, log } = this.#deps;
    await this.#save(state);
    try {
      // Stop writers before capturing the database and leave the old pointer in place until the backup exists.
      await service.stop();
      await backupDatabase(state.database, this.#backup(state));
    } catch (error) {
      await this.#abandonBackup(state);
      await this.#report(
        undefined,
        'Database backup failed\n' + errorMessage(error),
        state.id,
      );
      throw error;
    }

    state = { ...state, phase: 'deploy' };
    await this.#save(state);
    let failure: string | undefined;
    try {
      await releases.activate(state.to);
      failure = await this.#startAndCheck(state.to);
    } catch (error) {
      failure = errorMessage(error);
    }
    if (failure) {
      await this.#rollback(state, failure);
      return;
    }
    await this.#finish(state, 'deployed');
    log('update.deployed', { from: state.from, to: state.to });
  }

  #backup(state: Deployment, name = 'before.db') {
    return join(this.#deps.backups, state.id, name);
  }

  async #abandonBackup(state: Deployment) {
    await this.#deps.service.start();
    await rm(this.#file('deployment'), { force: true });
    await rm(this.#file('approval'), { force: true });
    this.#deps.log('update.backup_abandoned', {
      from: state.from,
      to: state.to,
    });
  }

  async #rollback(state: Deployment, failure: string) {
    const { directory, service, releases, log } = this.#deps;
    const reason =
      state.reason ??
      'Health checks failed: ' + failure + (await this.#logTail());
    const failed = join(directory, 'failed');
    await mkdir(failed, { recursive: true, mode: 0o700 });
    await atomicWrite(join(failed, state.to), reason);
    if (state.phase !== 'rollback') {
      state = { ...state, phase: 'rollback', reason };
      await this.#save(state);
    }
    let unhealthy: string | undefined;
    try {
      await service.stop();
      if ((await releases.current()) === state.to)
        await saveFailedDatabase(
          state.database,
          this.#backup(state, 'failed.db'),
        );
      await restoreDatabase(state.database, this.#backup(state));
      await releases.activate(state.from);
      unhealthy = await this.#startAndCheck(state.from);
    } catch (error) {
      unhealthy = errorMessage(error);
    }
    log('update.rollback', {
      from: state.to,
      to: state.from,
      reason,
      unhealthy,
    });
    if (unhealthy) {
      await this.#save({ ...state, phase: 'rollback_failed' });
      await rm(this.#file('approval'), { force: true });
      log('update.rollback_failed', {
        from: state.to,
        to: state.from,
        reason: unhealthy + (await this.#logTail()),
      });
      return;
    }
    await this.#finish(state, 'rolled_back');
  }

  async #logTail() {
    const logs = await this.#deps.service.logs().catch(() => '');
    return logs ? '\n' + logs.slice(-2_500) : '';
  }

  async #startAndCheck(sha: string) {
    const { service, gateway } = this.#deps;
    const deadline = Date.now() + this.#clock.health;
    await service.start(AbortSignal.timeout(this.#clock.health));
    let reason = 'gateway service is not active';
    while (Date.now() < deadline) {
      const signal = AbortSignal.timeout(
        Math.max(1, Math.min(5_000, deadline - Date.now())),
      );
      try {
        if (await service.active(signal)) {
          const status = await gateway.status(signal);
          reason = healthFailure(sha, status) ?? '';
          if (!reason && Date.now() <= deadline) return;
        } else reason = 'gateway service is not active';
      } catch (error) {
        reason = errorMessage(error);
      }
      await delay(
        Math.min(this.#clock.healthPoll, Math.max(0, deadline - Date.now())),
      );
    }
    return reason || 'gateway health check timed out';
  }

  async #recover() {
    const { gateway } = this.#deps;
    const state = await readUpdateFile<Deployment>(this.#file('deployment'));
    if (state?.phase === 'rollback_failed') return true;
    if (state) {
      const notice = await readUpdateFile<UpdateNotice>(this.#file('notice'));
      if (notice?.approvalId === state.id) {
        await rm(this.#file('approval'), { force: true });
        await rm(this.#file('deployment'), { force: true });
      } else if (state.phase === 'backup') await this.#abandonBackup(state);
      else
        await this.#rollback(
          state,
          'Updater restarted before deployment completed',
        );
      await gateway.resume().catch(() => {});
      return true;
    }
    const approval = await readUpdateFile<PendingApproval>(
      this.#file('approval'),
    );
    if (approval) {
      await this.#awaitApproval(approval);
      return true;
    }
    return false;
  }
}

function healthFailure(sha: string, status: UpdateStatus) {
  if (status.sha !== sha) return 'gateway revision does not match ' + sha;
  if (!status.schemaMatches)
    return 'database schema does not match the release';
  const unattached = [
    ...status.platforms
      .filter(({ attached }) => !attached)
      .map(({ id }) => 'platform/' + id),
    ...status.agents
      .filter(({ attached }) => !attached)
      .map(({ id }) => 'agent/' + id),
  ];
  if (unattached.length) return 'unattached: ' + unattached.join(', ');
}
