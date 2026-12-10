import type { JobRecord } from '@tsugimori/plugin-sdk';

import { drizzle } from 'drizzle-orm/node-sqlite';
import { migrate } from 'drizzle-orm/node-sqlite/migrator';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { SqliteStore } from '../src/index.ts';

test('the runners migration renames succeeded jobs to done and adds runner columns', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'tsugimori-store-runners-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const path = join(temp, 'store.db');
  const migrations = fileURLToPath(new URL('../drizzle/', import.meta.url));
  const legacyMigrations = join(temp, 'drizzle');
  await mkdir(legacyMigrations);
  for (const folder of (await readdir(migrations)).sort()) {
    if (folder.endsWith('_runners')) break;
    await symlink(
      join(migrations, folder),
      join(legacyMigrations, folder),
      'dir',
    );
  }
  const legacy = new DatabaseSync(path);
  try {
    migrate(drizzle({ client: legacy }), {
      migrationsFolder: legacyMigrations,
    });
    legacy.exec(
      "INSERT INTO jobs (adapter_id, chat_id, id, user_id, provider, label, status, output, started_at) VALUES ('a', 'c', 'old', 'u', 'exec', 'l', 'succeeded', 'ok', 1)",
    );
  } finally {
    legacy.close();
  }
  const store = new SqliteStore(path);
  try {
    const job = store.getJob('old');
    assert.equal(job?.status, 'done');
    assert.equal(job?.activeMs, 0);
    assert.equal(job?.timeoutMs, 3_600_000);
    assert.equal(job?.lastSeq, 0);
    assert.equal(job?.runnerId, null);
  } finally {
    store.close();
  }
});

const base: Omit<JobRecord, 'id' | 'provider' | 'runnerId' | 'status'> = {
  adapterId: 'a',
  chatId: 'c',
  threadId: null,
  userId: 'u',
  taskId: null,
  label: 'l',
  exitCode: null,
  output: '',
  startedAt: 1,
  endedAt: null,
  notifiedAt: null,
  ticketId: null,
  stateReason: null,
  then: null,
  request: null,
  sessionId: null,
  branch: null,
  baseSha: null,
  headSha: null,
  result: null,
  activeMs: 0,
  timeoutMs: 1,
  display: null,
  lastSeq: 0,
};

test('job events deduplicate on job and seq; runner jobs have their own limit', () => {
  const store = new SqliteStore(':memory:');
  try {
    const limits = { chat: 1, total: 1 };
    const exec = { provider: 'exec', runnerId: null } as const;
    const runner = { provider: 'runner', runnerId: 'box' } as const;
    assert.equal(
      store.createJob(
        { ...base, ...exec, id: 'exec', status: 'running' },
        limits,
      ),
      'created',
    );
    // Exec jobs do not count toward the runner limit and the other way round.
    assert.equal(
      store.createJob(
        { ...base, ...runner, id: 'r1', status: 'queued' },
        limits,
      ),
      'created',
    );
    assert.equal(
      store.createJob(
        { ...base, ...runner, id: 'r2', status: 'waiting_input' },
        limits,
      ),
      'total',
    );
    assert.deepEqual(
      store.activeRunnerJobs('box').map(({ id }) => id),
      ['r1'],
    );
    const event = {
      jobId: 'r1',
      seq: 1,
      kind: 'progress' as const,
      text: 'step',
      data: null,
      at: 5,
    };
    assert.equal(store.addJobEvent(event), true);
    assert.equal(store.addJobEvent({ ...event, text: 'again' }), false);
    assert.equal(store.nextGatewayJobSeq('r1'), -1);
    store.addJobEvent({ ...event, seq: -1, kind: 'state', text: '' });
    assert.equal(store.nextGatewayJobSeq('r1'), -2);
    assert.deepEqual(
      store.jobEvents('r1', { kinds: ['progress'] }).map(({ text }) => text),
      ['step'],
    );
    // Only the given source states move.
    assert.equal(
      store.updateJob('r1', { status: 'running' }, ['waiting_input']),
      undefined,
    );
    assert.equal(
      store.updateJob('r1', { status: 'running' }, ['queued'])?.status,
      'running',
    );
    // Interrupting at startup leaves runner jobs alone.
    assert.deepEqual(
      store.interruptJobs(9, 'restart').map(({ id }) => id),
      ['exec'],
    );
    store.saveRunner({
      id: 'box',
      tokenHash: 'hash',
      pairingDigest: null,
      pairingExpiresAt: null,
      local: false,
      createdByAdapterId: 'a',
      createdByUserId: 'u',
      setupChat: { adapterId: 'a', chatId: 'c' },
      createdAt: 1,
      pairedAt: 2,
      lastConnectedAt: null,
      lastSeenAt: null,
      sha: null,
      protocol: null,
      capabilities: { backend: 'podman' },
    });
    assert.equal(store.runnerByTokenHash('hash')?.id, 'box');
    assert.deepEqual(store.getRunner('box')?.setupChat, {
      adapterId: 'a',
      chatId: 'c',
    });
    assert.equal(store.deleteRunner('box'), true);
    assert.equal(store.listRunners().length, 0);
  } finally {
    store.close();
  }
});

test('job status counts and the tickets of the jobs a task started', () => {
  const store = new SqliteStore(':memory:');
  try {
    const limits = { chat: 10, total: 10 };
    const runner = { provider: 'runner', runnerId: 'box' } as const;
    const jobs: [string, JobRecord['status'], string | null, number | null][] =
      [
        ['q', 'queued', 'task-1', 7],
        ['r1', 'running', 'task-1', 3],
        ['r2', 'running', 'task-1', 7],
        ['w', 'waiting_input', 'task-1', null],
        ['d', 'done', 'task-2', 9],
      ];
    for (const [id, status, taskId, ticketId] of jobs)
      store.createJob(
        { ...base, ...runner, id, status, taskId, ticketId },
        limits,
      );
    assert.deepEqual(store.jobStatusCounts(), { queued: 1, running: 2 });
    assert.deepEqual(store.taskJobTickets('task-1'), [3, 7]);
    assert.deepEqual(store.taskJobTickets('task-2'), [9]);
    assert.deepEqual(store.taskJobTickets('none'), []);
  } finally {
    store.close();
  }
});
