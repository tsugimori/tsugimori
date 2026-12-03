import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';

import type { ApprovalState, UpdateNotice } from '../src/local.ts';

import { readUpdateFile } from '../src/local.ts';
import { BuildFailure } from '../src/releases.ts';
import { Updater } from '../src/updater.ts';

const old = 'a'.repeat(40);
const next = 'b'.repeat(40);
const newer = 'c'.repeat(40);

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'tsugimori-update-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = join(directory, 'app.db');
  const backups = join(directory, 'backups');
  const sql = (text: string) => {
    const db = new DatabaseSync(database);
    try {
      db.exec(text);
    } finally {
      db.close();
    }
  };
  sql(
    "PRAGMA journal_mode = WAL; CREATE TABLE entries (value TEXT); INSERT INTO entries VALUES ('before');",
  );

  const options = {
    buildFailure: undefined as BuildFailure | undefined,
    busy: 0,
    decision: { status: 'ended' } as ApprovalState,
    latest: next,
    rejectCandidate: false,
    rejectRollback: false,
  };
  const calls: string[] = [];
  const reports: string[] = [];
  const events: { event: string; fields: Record<string, unknown> }[] = [];
  const proposal = {
    from: old,
    to: next,
    subjects: ['feat: add search'],
    migrations: true,
  };
  let current = old;
  let stopped = false;
  let candidateStarted = false;
  let cards = 0;
  const updater = new Updater({
    directory,
    backups,
    gateway: {
      approval: async () => options.decision,
      drain: async () => {
        calls.push('drain');
        return options.busy-- > 0 ? { busy: true } : { database };
      },
      propose: async (request) => {
        assert.deepEqual(request, {
          ...proposal,
          to: current === old ? options.latest : newer,
          requesterTask: 'request',
        });
        calls.push('card');
        return { id: 'approval-' + ++cards, expiresAt: Date.now() + 60_000 };
      },
      report: async (_task, text) => {
        reports.push(text);
      },
      resume: async () => {
        calls.push('resume');
      },
      status: async () => ({
        agents: [],
        platforms: [
          {
            id: 'chat',
            attached:
              !options.rejectRollback || !candidateStarted || current === next,
          },
        ],
        schemaMatches: current !== next || !options.rejectCandidate,
        sha: current,
      }),
    },
    log: (event, fields) => events.push({ event, fields }),
    releases: {
      activate: async (sha) => {
        assert.ok(stopped);
        current = sha;
        calls.push('activate:' + sha);
      },
      build: async () => {
        calls.push('build');
        if (options.buildFailure) throw options.buildFailure;
      },
      current: async () => current,
      describe: async (from, to) => ({ ...proposal, from, to }),
      latest: async () => options.latest,
      retain: async () => {},
    },
    service: {
      active: async () => !stopped,
      logs: async () => 'gateway log tail',
      start: async () => {
        stopped = false;
        calls.push('start:' + current);
        if (current === next) {
          candidateStarted = true;
          sql(
            "ALTER TABLE entries ADD COLUMN new_column TEXT; INSERT INTO entries VALUES ('after', 'migration');",
          );
        }
      },
      stop: async () => {
        stopped = true;
        calls.push('stop');
      },
    },
    timing: {
      approvalPoll: 2,
      health: 75,
      healthPoll: 2,
      idle: 2_000,
      idlePoll: 2,
    },
  });
  return {
    approve() {
      options.decision = { status: 'approved', decidedAt: Date.now() };
    },
    backups,
    calls,
    current: () => current,
    database,
    directory,
    events,
    options,
    reports,
    run: () => updater.check('request'),
  };
}

function values(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db
      .prepare('SELECT value FROM entries ORDER BY rowid')
      .all()
      .map(({ value }) => value);
  } finally {
    db.close();
  }
}

test('reports up to date without building or asking for approval', async (t) => {
  const f = await fixture(t);
  f.options.latest = old;
  await f.run();
  assert.deepEqual(f.reports, ['up to date']);
  assert.deepEqual(f.calls, []);
});

test('builds before posting the card and stops on denial', async (t) => {
  const f = await fixture(t);
  await f.run();
  assert.deepEqual(f.calls, ['build', 'card']);
  assert.equal(f.current(), old);
  assert.deepEqual(values(f.database), ['before']);
});

for (const step of ['build', 'check']) {
  test(
    step +
      ' failure keeps the old release active and reports the tail without a card',
    async (t) => {
      const f = await fixture(t);
      f.options.buildFailure = new BuildFailure(step, new Error('diagnostic'));
      await f.run();
      assert.deepEqual(f.calls, ['build']);
      assert.equal(f.current(), old);
      assert.deepEqual(f.reports, [step + ' failed\ndiagnostic']);
      assert.deepEqual(f.events.at(-1), {
        event: 'update.build_failed',
        fields: { from: old, to: next, step, logTail: 'diagnostic' },
      });
    },
  );
}

test('approval waits for the gateway to drain before backing up and activating the release', async (t) => {
  const f = await fixture(t);
  f.options.busy = 2;
  f.approve();
  await f.run();
  assert.deepEqual(f.calls, [
    'build',
    'card',
    'drain',
    'drain',
    'drain',
    'stop',
    'activate:' + next,
    'start:' + next,
    'resume',
  ]);
  assert.equal(f.current(), next);
  assert.deepEqual(values(join(f.backups, 'approval-1', 'before.db')), [
    'before',
  ]);
  assert.deepEqual(
    await readUpdateFile<UpdateNotice>(join(f.directory, 'notice.json')),
    {
      approvalId: 'approval-1',
      outcome: 'deployed',
      sha: next,
    },
  );
});

test('health failure preserves the failed database, restores the old database and suppresses the failed SHA', async (t) => {
  const f = await fixture(t);
  f.options.rejectCandidate = true;
  f.approve();
  await f.run();
  assert.equal(f.current(), old);
  assert.deepEqual(values(f.database), ['before']);
  assert.deepEqual(values(join(f.backups, 'approval-1', 'failed.db')), [
    'before',
    'after',
  ]);
  const notice = await readUpdateFile<UpdateNotice>(
    join(f.directory, 'notice.json'),
  );
  assert.equal(notice?.outcome, 'rolled_back');
  assert.equal(notice.sha, old);
  assert.match(
    notice.reason!,
    /schema does not match the release\ngateway log tail/,
  );
  const calls = f.calls.slice();
  await f.run();
  assert.deepEqual(f.calls, calls);
  f.options.latest = newer;
  f.options.decision = { status: 'ended' };
  await f.run();
  assert.deepEqual(f.calls.slice(calls.length), ['build', 'card']);
});

test('an unhealthy rollback logs and stops without another attempt or a startup notice', async (t) => {
  const f = await fixture(t);
  f.options.rejectCandidate = true;
  f.options.rejectRollback = true;
  f.approve();
  await f.run();
  assert.equal(f.current(), old);
  assert.deepEqual(values(f.database), ['before']);
  assert.match(
    await readFile(join(f.directory, 'deployment.json'), 'utf8'),
    /rollback_failed/,
  );
  assert.ok(f.events.some(({ event }) => event === 'update.rollback_failed'));
  await assert.rejects(readFile(join(f.directory, 'notice.json')), {
    code: 'ENOENT',
  });
  const calls = f.calls.slice();
  await f.run();
  assert.deepEqual(f.calls, calls);
});
