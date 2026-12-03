import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';

import type { ApprovalState, UpdateNotice } from '../src/local.ts';

import { readUpdateFile } from '../src/local.ts';
import { command, Releases } from '../src/releases.ts';
import { Updater } from '../src/updater.ts';

const git = (cwd: string, ...args: string[]) =>
  command('git', args, cwd, { capture: true });

async function slotFixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'tsugimori-update-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const app = join(directory, 'app');
  const source = join(directory, 'source');
  const bin = join(directory, 'bin');
  const repo = join(app, 'repo.git');
  const a = join(app, 'slots', 'a');
  const b = join(app, 'slots', 'b');
  const pointer = join(app, 'current');
  await Promise.all([mkdir(app), mkdir(source), mkdir(bin)]);
  await git(source, 'init', '--initial-branch=main');
  const commit = async (subject: string) => {
    await git(source, 'add', '.');
    await git(
      source,
      '-c',
      'user.name=Updater Test',
      '-c',
      'user.email=updater@example.com',
      'commit',
      '--no-gpg-sign',
      '--allow-empty',
      '-m',
      subject,
    );
    return git(source, 'rev-parse', 'HEAD');
  };
  await writeFile(join(source, '.gitignore'), 'dist/\n');
  const old = await commit('feat: initial release');
  await git(app, 'clone', '--bare', source, 'repo.git');
  await git(
    repo,
    'config',
    'remote.origin.fetch',
    '+refs/heads/*:refs/remotes/origin/*',
  );
  await git(
    app,
    '--git-dir=repo.git',
    'worktree',
    'add',
    '--detach',
    'slots/a',
    old,
  );
  await git(
    app,
    '--git-dir=repo.git',
    'worktree',
    'add',
    '--detach',
    'slots/b',
    old,
  );
  await writeFile(join(a, 'DEPLOYED_COMMIT'), old + '\n');
  await symlink('slots/a', pointer);

  const migrations = join(source, 'packages', 'storage-sqlite', 'drizzle');
  await mkdir(migrations, { recursive: true });
  await writeFile(join(migrations, 'migration.sql'), 'SELECT 1;\n');
  const next = await commit('feat: add search');
  const newer = await commit('fix: refine search');

  const path = process.env.PATH!;
  process.env.PATH = bin + ':' + path;
  t.after(() => {
    process.env.PATH = path;
  });
  await writeFile(
    join(bin, 'post-checkout'),
    '#!/bin/sh\ntest ! -e DEPLOYED_COMMIT\n',
    { mode: 0o755 },
  );
  await git(repo, 'config', 'core.hooksPath', bin);
  await writeFile(
    join(bin, 'corepack'),
    String.raw`#!/bin/sh
set -eu
test ! -e DEPLOYED_COMMIT
printf '%s\n' "$*" >> build-steps
if [ "$2" = -s ] && [ -f ../../fail-step ] && [ "$3" = "$(cat ../../fail-step)" ]; then
  echo diagnostic >&2
  exit 1
fi
`,
    { mode: 0o755 },
  );
  const releases = new Releases(app, 'origin', 'main');
  assert.equal(await releases.latest(), newer);
  return { a, app, b, directory, newer, next, old, pointer, releases };
}

test('builds and reuses the inactive worktree without touching the active slot or updater', async (t) => {
  const { a, app, b, newer, next, old, pointer, releases } =
    await slotFixture(t);
  await git(
    app,
    '--git-dir=repo.git',
    'worktree',
    'add',
    '--detach',
    'updater',
    old,
  );
  const updater = join(app, 'updater');
  for (const slot of [a, b, updater]) {
    await mkdir(join(slot, 'dist'));
    await writeFile(join(slot, 'dist', 'stale'), 'existing build');
  }
  await writeFile(join(b, '.gitignore'), 'local change\n');

  await releases.build(next);
  assert.equal(await readlink(pointer), 'slots/a');
  assert.equal(await releases.current(), old);
  assert.equal(await git(a, 'rev-parse', 'HEAD'), old);
  assert.equal(await git(b, 'rev-parse', 'HEAD'), next);
  assert.equal(await readFile(join(b, '.gitignore'), 'utf8'), 'dist/\n');
  assert.equal(await readFile(join(b, 'DEPLOYED_COMMIT'), 'utf8'), next + '\n');
  assert.equal(
    await readFile(join(a, 'dist', 'stale'), 'utf8'),
    'existing build',
  );
  await assert.rejects(readFile(join(b, 'dist', 'stale')), { code: 'ENOENT' });
  const steps =
    'pnpm install --frozen-lockfile\npnpm -s build\npnpm -s check\n';
  assert.equal(await readFile(join(b, 'build-steps'), 'utf8'), steps);

  const keep = join(b, 'keep-on-reuse');
  await writeFile(keep, 'keep');
  await releases.build(next);
  assert.equal(await readFile(keep, 'utf8'), 'keep');
  assert.equal(await readFile(join(b, 'build-steps'), 'utf8'), steps);

  await releases.activate(next);
  await releases.build(newer);
  assert.equal(await readlink(pointer), 'slots/b');
  assert.equal(await releases.current(), next);
  assert.equal(await git(a, 'rev-parse', 'HEAD'), newer);
  assert.equal(
    await readFile(join(a, 'DEPLOYED_COMMIT'), 'utf8'),
    newer + '\n',
  );
  assert.equal(await readFile(join(b, 'DEPLOYED_COMMIT'), 'utf8'), next + '\n');
  assert.equal(await git(updater, 'rev-parse', 'HEAD'), old);
  assert.equal(
    await readFile(join(updater, 'dist', 'stale'), 'utf8'),
    'existing build',
  );
});

test('activate refuses a slot with a different marker', async (t) => {
  const { b, newer, next, pointer, releases } = await slotFixture(t);
  await releases.build(next);
  await writeFile(join(b, 'DEPLOYED_COMMIT'), newer + '\n');
  await assert.rejects(
    releases.activate(next),
    /Release marker does not match/,
  );
  assert.equal(await readlink(pointer), 'slots/a');
});

test('current rejects a target outside the slots even with a valid marker', async (t) => {
  const { directory, old, pointer, releases } = await slotFixture(t);
  await writeFile(join(directory, 'DEPLOYED_COMMIT'), old + '\n');
  await rm(pointer);
  await symlink('..', pointer);
  await assert.rejects(
    releases.current(),
    /app\/current must point to slots\/a or slots\/b/,
  );
});

async function fixture(t: TestContext) {
  const slots = await slotFixture(t);
  const { directory, next, old, releases } = slots;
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
    busy: 0,
    decision: { status: 'ended' } as ApprovalState,
    latest: next,
    rejectCandidate: false,
    rejectRollback: false,
  };
  const calls: string[] = [];
  const reports: string[] = [];
  const events: { event: string; fields: Record<string, unknown> }[] = [];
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
          from: old,
          to: options.latest,
          subjects:
            options.latest === next
              ? ['feat: add search']
              : ['fix: refine search', 'feat: add search'],
          migrations: true,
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
      status: async () => {
        const current = await releases.current();
        return {
          agents: [],
          platforms: [
            {
              id: 'chat',
              attached:
                !options.rejectRollback ||
                !candidateStarted ||
                current === next,
            },
          ],
          schemaMatches: current !== next || !options.rejectCandidate,
          sha: current,
        };
      },
    },
    log: (event, fields) => events.push({ event, fields }),
    releases: {
      activate: async (sha) => {
        assert.ok(stopped);
        await releases.activate(sha);
        calls.push('activate:' + sha);
      },
      build: async (sha) => {
        calls.push('build');
        await releases.build(sha);
      },
      current: () => releases.current(),
      describe: (from, to) => releases.describe(from, to),
      latest: async () => options.latest,
    },
    service: {
      active: async () => !stopped,
      logs: async () => 'gateway log tail',
      start: async () => {
        const current = await releases.current();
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
    ...slots,
    approve() {
      options.decision = { status: 'approved', decidedAt: Date.now() };
    },
    backups,
    calls,
    current: () => releases.current(),
    database,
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
  f.options.latest = f.old;
  await f.run();
  assert.deepEqual(f.reports, ['up to date']);
  assert.deepEqual(f.calls, []);
});

test('builds before posting the card and stops on denial', async (t) => {
  const f = await fixture(t);
  await f.run();
  assert.deepEqual(f.calls, ['build', 'card']);
  assert.equal(await f.current(), f.old);
  assert.deepEqual(values(f.database), ['before']);
});

for (const step of ['build', 'check']) {
  test(
    step +
      ' failure keeps the old release active and reports the tail without a card',
    async (t) => {
      const f = await fixture(t);
      const marker = join(f.b, 'DEPLOYED_COMMIT');
      await writeFile(marker, f.old + '\n');
      await writeFile(join(f.app, 'fail-step'), step);
      await f.run();
      assert.deepEqual(f.calls, ['build']);
      assert.equal(await f.current(), f.old);
      assert.equal(await git(f.b, 'rev-parse', 'HEAD'), f.next);
      await assert.rejects(readFile(marker), { code: 'ENOENT' });
      await assert.rejects(
        f.releases.activate(f.next),
        /Release marker does not match/,
      );
      assert.deepEqual(f.reports, [step + ' failed\ndiagnostic']);
      assert.deepEqual(f.events.at(-1), {
        event: 'update.build_failed',
        fields: { from: f.old, to: f.next, step, logTail: 'diagnostic' },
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
    'activate:' + f.next,
    'start:' + f.next,
    'resume',
  ]);
  assert.equal(await f.current(), f.next);
  assert.equal(await readlink(f.pointer), 'slots/b');
  assert.deepEqual(values(join(f.backups, 'approval-1', 'before.db')), [
    'before',
  ]);
  assert.deepEqual(
    await readUpdateFile<UpdateNotice>(join(f.directory, 'notice.json')),
    {
      approvalId: 'approval-1',
      outcome: 'deployed',
      sha: f.next,
    },
  );
});

test('health failure preserves the failed database, restores the old database and suppresses the failed SHA', async (t) => {
  const f = await fixture(t);
  f.options.rejectCandidate = true;
  f.approve();
  await f.run();
  assert.equal(await f.current(), f.old);
  assert.equal(await readlink(f.pointer), 'slots/a');
  assert.equal(
    await readFile(join(f.b, 'DEPLOYED_COMMIT'), 'utf8'),
    f.next + '\n',
  );
  assert.deepEqual(values(f.database), ['before']);
  assert.deepEqual(values(join(f.backups, 'approval-1', 'failed.db')), [
    'before',
    'after',
  ]);
  const notice = await readUpdateFile<UpdateNotice>(
    join(f.directory, 'notice.json'),
  );
  assert.equal(notice?.outcome, 'rolled_back');
  assert.equal(notice.sha, f.old);
  assert.match(
    notice.reason!,
    /schema does not match the release\ngateway log tail/,
  );
  const calls = f.calls.slice();
  await f.run();
  assert.deepEqual(f.calls, calls);
  f.options.latest = f.newer;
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
  assert.equal(await f.current(), f.old);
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
