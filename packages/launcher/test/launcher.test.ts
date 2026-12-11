import assert from 'node:assert/strict';
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { UpdateProposal, UpdateReport } from '../src/protocol.ts';
import type { SwitchState } from '../src/state.ts';

import { Gateway } from '../src/gateway.ts';
import { Launcher } from '../src/launcher.ts';
import { backupDatabase, Releases } from '../src/releases.ts';

const from = 'a'.repeat(40);
const to = 'b'.repeat(40);
const timing = {
  approvalPoll: 20,
  checkMinute: 60_000,
  idle: 5_000,
  idlePoll: 25,
  health: 800,
  healthPoll: 20,
  resumeRetry: 20,
};

interface Event {
  body?: {
    approvalId?: string;
    boot?: boolean;
    bootloaderOutdated?: boolean;
    report?: UpdateReport;
    requesterTask?: string;
    requesterTasks?: string[];
    source?: { branch: string; url: string };
    update?: UpdateProposal;
  };
  event: string;
  id?: string;
  nodeOptions?: string;
  slot?: string;
  workspace?: string;
}

/**
 * Stops the clock from a gateway's first status request until it answers one
 * or exits. The health window then counts only time the gateway can reply in,
 * so a slow gateway start on a busy host cannot use it up. With `stall` set, a
 * gateway that has answered leaves later status requests unanswered.
 */
function watchStatus(t: TestContext) {
  const now = Date.now;
  let offset = 0;
  let held: { at: number; child: object } | undefined;
  const release = (child: object) => {
    if (held?.child !== child) return;
    offset = now() - held.at;
    held = undefined;
  };
  const answered = new WeakSet<object>();
  const status = { stall: false, unanswered: 0 };
  t.mock.method(Date, 'now', () => held?.at ?? now() - offset);
  const { request } = Gateway.prototype;
  t.mock.method(
    Gateway.prototype,
    'request',
    function (this: Gateway, ...args: Parameters<Gateway['request']>) {
      const [type, , signal] = args;
      const child = this.current;
      if (type !== 'status' || !child) return request.apply(this, args);
      if (answered.has(child)) {
        if (!status.stall) return request.apply(this, args);
        status.unanswered++;
        return new Promise((_, reject) =>
          signal?.addEventListener('abort', () => reject(signal.reason)),
        );
      }
      if (!held) {
        held = { at: now() - offset, child };
        void child.exited.then(() => release(child));
      }
      return request.apply(this, args).then((body) => {
        answered.add(child);
        release(child);
        return body;
      });
    },
  );
  return status;
}

async function fixture(t: TestContext) {
  const status = watchStatus(t);
  const root = await mkdtemp(join(tmpdir(), 'tsugimori-launcher-'));
  const app = join(root, 'app');
  const workspace = join(root, 'ws');
  const database = join(workspace, 'data', 'test.db');
  const backups = join(workspace, 'data', 'backups', 'card');
  const backup = join(backups, 'before.db');
  const current = join(app, 'current');
  const switchPath = join(app, 'switch.json');
  const bin = join(root, 'bin');
  const b = join(app, 'slots/b');
  await mkdir(bin);
  await mkdir(dirname(database), { recursive: true });
  await mkdir(join(app, 'repo.git'), { recursive: true });
  const db = new DatabaseSync(database);
  db.exec("CREATE TABLE sample(value); INSERT INTO sample VALUES ('before')");
  db.close();
  for (const slot of ['a', 'b']) {
    const dir = join(app, 'slots', slot);
    const cli = join(dir, 'packages/cli/dist/index.js');
    const bootloader = join(dir, 'packages/launcher/bootloader.mjs');
    await mkdir(dirname(cli), { recursive: true });
    await mkdir(dirname(bootloader), { recursive: true });
    await writeFile(join(dir, 'package.json'), '{"type":"module"}');
    await writeFile(join(dir, 'head'), slot === 'a' ? from : to);
    await writeFile(
      bootloader,
      slot === 'a' ? 'old bootloader' : 'new bootloader',
    );
    await copyFile(new URL('../fixtures/gateway.mjs', import.meta.url), cli);
  }
  await copyFile(
    join(app, 'slots/a/packages/launcher/bootloader.mjs'),
    join(root, 'bootloader.mjs'),
  );
  await symlink('slots/a', current);
  for (const program of ['git', 'corepack']) {
    const path = join(bin, program);
    await copyFile(new URL('../fixtures/runner.mjs', import.meta.url), path);
    // A no-extension script outside a package uses syntax detection on Node 24.
    await chmod(path, 0o755);
  }
  const previousPath = process.env.PATH;
  process.env.PATH = bin + ':' + previousPath;
  process.env.LAUNCHER_FIXTURE = root;
  const stops: (() => Promise<number>)[] = [];
  t.after(async () => {
    for (const stop of stops) await stop().catch(() => {});
    process.env.PATH = previousPath;
    delete process.env.LAUNCHER_FIXTURE;
    await rm(root, { recursive: true, force: true });
  });
  async function events(): Promise<Event[]> {
    const text = await readFile(join(root, 'events'), 'utf8').catch(() => '');
    return text
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }
  return {
    app,
    b,
    backup,
    workspace,
    backups,
    current,
    events,
    status,
    switchPath,
    // The fake gateway polls for flags and reads them as soon as they exist,
    // so a flag appears only with its whole value.
    async flag(name: string, value = '') {
      const path = join(root, name);
      await writeFile(path + '.tmp', value);
      await rename(path + '.tmp', path);
    },
    clear: (name: string) => rm(join(root, name), { force: true }),
    launch(remote = 'origin', checkMinute = timing.checkMinute) {
      const controller = new AbortController();
      const done = new Launcher(
        {
          app,
          workspace,
          root,
          signal: controller.signal,
          branch: 'main',
          remote,
        },
        { ...timing, checkMinute },
      )
        .run()
        .catch((error: unknown) => {
          if (controller.signal.aborted) return 0;
          throw error;
        });
      const stop = () => {
        controller.abort();
        return done;
      };
      stops.push(stop);
      return { done, stop };
    },
    async until<T>(
      select: (rows: Event[]) => T | undefined | false,
    ): Promise<T> {
      const deadline = Date.now() + 8_000;
      do {
        const value = select(await events());
        if (value) return value;
        await delay(10);
      } while (Date.now() < deadline);
      assert.fail('Event not reached: ' + JSON.stringify(await events()));
    },
    async switching(phase: SwitchState['phase']) {
      await backupDatabase(database, backup);
      const handoff: SwitchState = {
        from: 'a',
        to: 'b',
        fromSha: from,
        toSha: to,
        approvalId: 'card',
        phase,
        database,
        backup,
        deadline: Date.now() + 300_000,
        ...(phase === 'rolling_back'
          ? { reason: 'launcher exited with 9' }
          : {}),
      };
      await writeFile(switchPath, JSON.stringify(handoff));
      if (phase === 'switching') {
        await rm(current);
        await symlink('slots/b', current);
      } else {
        const db = new DatabaseSync(database);
        db.exec("UPDATE sample SET value = 'new'");
        db.close();
      }
    },
    contents(path = database) {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        return db.prepare('SELECT value FROM sample').get()?.value;
      } finally {
        db.close();
      }
    },
  };
}

test(
  'boot check proposes, builds during approval, then drains and switches',
  { timeout: 20_000 },
  async (t) => {
    const f = await fixture(t);
    await f.flag('hold-build');
    await f.flag('busy');
    await f.flag('github-origin');
    const lines: string[] = [];
    t.mock.method(console, 'log', (line: string) => lines.push(line));
    const launcher = f.launch();
    const response = await f.until((events) =>
      events.find(({ id }) => id === 'boot'),
    );
    assert.deepEqual(response.body?.update, {
      commitCount: 1,
      commits: [{ sha: to, subject: 'fix: update test fixture' }],
      compareUrl: `https://github.com/example/framework/compare/${from}...${to}`,
      from,
      to,
      migrations: true,
    });
    const proposal = await f.until((events) =>
      events.find(({ event }) => event === 'propose'),
    );
    assert.equal(proposal.body?.boot, true);
    await f.until((events) => events.some(({ event }) => event === 'build'));
    await f.flag('approve');
    await delay(70);
    assert.equal(await readlink(f.current), 'slots/a');
    assert.ok(!(await f.events()).some(({ event }) => event === 'drain'));
    await f.clear('hold-build');
    assert.equal(await launcher.done, 75);
    assert.equal(await readlink(f.current), 'slots/b');
    const state: SwitchState = JSON.parse(await readFile(f.switchPath, 'utf8'));
    assert.deepEqual(
      [
        state.phase,
        state.from,
        state.to,
        state.fromSha,
        state.toSha,
        state.approvalId,
        state.backup,
      ],
      ['switching', 'a', 'b', from, to, 'card', f.backup],
    );
    assert.ok(state.deadline > Date.now());
    assert.equal(f.contents(state.backup), 'before');
    const events = await f.events();
    assert.equal(events.filter(({ event }) => event === 'drain').length, 2);
    assert.ok(
      events.findIndex(({ event }) => event === 'build') <
        events.findIndex(({ event }) => event === 'drain'),
    );
    const logged = lines.map(
      (line) => JSON.parse(line) as Record<string, unknown>,
    );
    const exited = logged.findIndex(({ event }) => event === 'gateway.exited');
    // The old gateway's planned stop is logged before the switch.
    assert.ok(
      exited >= 0 &&
        exited < logged.findIndex(({ event }) => event === 'update.switching'),
    );
    const { stopMs, uptimeMs, pid, ...exit } = logged[exited]!;
    assert.ok(typeof stopMs === 'number' && typeof uptimeMs === 'number');
    assert.equal(typeof pid, 'number');
    assert.deepEqual(exit, {
      event: 'gateway.exited',
      code: 0,
      signal: null,
      planned: true,
      killed: false,
      reason: 'gateway exited with 0',
    });
  },
);

test('caps the commit list while reporting the total and handles GitHub SSH URLs', async (t) => {
  const f = await fixture(t);
  await f.flag('long-history');
  const launcher = f.launch('git@github.com:example/framework.git');
  const response = await f.until((events) =>
    events.find(({ id }) => id === 'boot'),
  );
  const update = response.body?.update;
  assert.equal(update?.commitCount, 23);
  assert.equal(update.commits.length, 20);
  assert.equal(update.commits.at(-1)?.subject, 'subject 19');
  assert.equal(
    update.compareUrl,
    `https://github.com/example/framework/compare/${from}...${to}`,
  );
  assert.equal(await launcher.stop(), 0);
});

test(
  'periodic checks with auto updates off keep one card while pending and after denial',
  { timeout: 20_000 },
  async (t) => {
    const f = await fixture(t);
    await f.flag('skip-boot');
    await f.flag('periodic');
    const launcher = f.launch('origin', 70);
    await f.until(
      (events) =>
        events.filter(({ event }) => event === 'propose').length === 2,
    );
    assert.equal(
      (await f.events()).filter(({ event }) => event === 'card').length,
      1,
    );
    await f.flag('deny');
    await f.until(
      (events) =>
        events.filter(({ event }) => event === 'propose').length === 3,
    );
    assert.equal(
      (await f.events()).filter(({ event }) => event === 'card').length,
      1,
    );
    assert.equal(await launcher.stop(), 0);
  },
);

test(
  'an automatic check builds and switches without a card and reports after health passes',
  { timeout: 20_000 },
  async (t) => {
    const f = await fixture(t);
    await f.flag('auto');
    await f.flag('busy');
    const launcher = f.launch();
    assert.equal(await launcher.done, 75);
    const events = await f.events();
    assert.equal(
      events.filter(({ event }) => event === 'auto_approved').length,
      1,
    );
    assert.equal(events.filter(({ event }) => event === 'drain').length, 2);
    assert.ok(events.every(({ event }) => event !== 'card'));
    assert.equal(f.contents(f.backup), 'before');
    await f.flag('latest', to);
    const lines: string[] = [];
    t.mock.method(console, 'log', (line: string) => lines.push(line));
    const next = f.launch();
    const result = await f.until((events) =>
      events.find(({ event }) => event === 'report'),
    );
    assert.deepEqual(result.body?.report, { kind: 'updated', sha: to });
    assert.equal(result.body?.approvalId, 'card');
    assert.ok(
      lines
        .map((line) => JSON.parse(line) as { event: string; to?: string })
        .some(
          ({ event, to: sha }) => event === 'update.switched' && sha === to,
        ),
    );
    assert.equal(await next.stop(), 0);
  },
);

test(
  'periodic auto checks skip a failed build and apply a newer revision',
  { timeout: 20_000 },
  async (t) => {
    const f = await fixture(t);
    await f.flag('periodic');
    await f.flag('auto');
    await f.flag('build-error');
    const launcher = f.launch('origin', 120);
    const failure = await f.until((events) =>
      events.find(({ event }) => event === 'report'),
    );
    assert.deepEqual(failure.body?.report, {
      kind: 'build_failed',
      step: 'build',
      detail: 'expected build log tail',
    });
    assert.deepEqual(
      JSON.parse(await readFile(join(f.app, 'failed', to), 'utf8')),
      failure.body?.report,
    );
    await f.until(
      (events) => events.filter(({ event }) => event === 'fetch').length >= 3,
    );
    assert.equal(
      (await f.events()).filter(({ event }) => event === 'build').length,
      1,
    );
    assert.equal(
      (await f.events()).filter(({ event }) => event === 'propose').length,
      1,
    );
    await f.clear('build-error');
    const newer = 'c'.repeat(40);
    await f.flag('latest', newer);
    assert.equal(await launcher.done, 75);
    assert.equal(await readlink(f.current), 'slots/b');
    const state = JSON.parse(
      await readFile(f.switchPath, 'utf8'),
    ) as SwitchState;
    assert.equal(state.toSha, newer);
    assert.equal(
      (await f.events()).filter(({ event }) => event === 'build').length,
      2,
    );
  },
);

test(
  'a failed automatic backup marks the revision failed before reporting it',
  { timeout: 20_000 },
  async (t) => {
    const f = await fixture(t);
    await f.flag('auto');
    await f.flag('backup-error');
    const launcher = f.launch();
    const failure = await f.until((events) =>
      events.find(
        ({ event, body }) =>
          event === 'report' && body?.report?.kind === 'deploy_failed',
      ),
    );
    assert.equal(failure.body?.report?.kind, 'deploy_failed');
    assert.equal(failure.body.report.step, 'backup');
    assert.deepEqual(
      JSON.parse(await readFile(join(f.app, 'failed', to), 'utf8')),
      failure.body.report,
    );
    assert.equal(await readlink(f.current), 'slots/a');
    assert.equal(await launcher.stop(), 0);
  },
);

test('an on-request check returns a fetch error as raw detail without a report to the chat', async (t) => {
  const f = await fixture(t);
  await f.flag('skip-boot');
  await f.flag('fetch-error');
  const launcher = f.launch();
  await f.flag('request-check', 'task');
  const response = await f.until((events) =>
    events.find(({ id }) => id === 'check'),
  );
  assert.deepEqual(response.body, {
    status: 'failed',
    detail: 'expected fetch error',
  });
  await delay(200);
  assert.ok((await f.events()).every(({ event }) => event !== 'report'));
  assert.equal(await launcher.stop(), 0);
});

test('an on-request check that is up to date returns the latest revision without a report to the chat', async (t) => {
  const f = await fixture(t);
  await f.flag('skip-boot');
  await f.flag('latest', from);
  const launcher = f.launch();
  await f.flag('request-check', 'task');
  const response = await f.until((events) =>
    events.find(({ id }) => id === 'check'),
  );
  assert.deepEqual(response.body, { status: 'checked', latest: from });
  await delay(200);
  assert.ok((await f.events()).every(({ event }) => event !== 'report'));
  assert.equal(await launcher.stop(), 0);
});

test(
  'build failure reports the step and tail with the approval id',
  { timeout: 20_000 },
  async (t) => {
    const f = await fixture(t);
    await f.flag('build-error');
    const launcher = f.launch();
    const result = await f.until((events) =>
      events.find(({ event }) => event === 'report'),
    );
    assert.equal(result.body?.approvalId, 'card');
    assert.deepEqual(result.body?.report, {
      kind: 'build_failed',
      step: 'build',
      detail: 'expected build log tail',
    });
    await assert.rejects(readFile(join(f.app, 'failed', to)), {
      code: 'ENOENT',
    });
    await assert.rejects(readFile(f.switchPath), { code: 'ENOENT' });
    assert.equal(await launcher.stop(), 0);
  },
);

function launcherLogs(t: TestContext) {
  const lines: Record<string, unknown>[] = [];
  t.mock.method(console, 'log', (line: string) => {
    lines.push(JSON.parse(line) as Record<string, unknown>);
  });
  return lines;
}

test('resume retries with backoff and logs each failure until the gateway acknowledges', async (t) => {
  const f = await fixture(t);
  const logs = launcherLogs(t);
  await f.flag('skip-boot');
  await f.flag('resume-fail', '2');
  await f.switching('switching');
  const launcher = f.launch();
  await f.until(
    (events) => events.filter(({ event }) => event === 'resume').length === 3,
  );
  await f.until(() => logs.some(({ event }) => event === 'update.resumed'));
  assert.deepEqual(
    logs
      .filter(({ event }) => String(event).startsWith('update.resume'))
      .map(({ event, attempt, gaveUp }) => [event, attempt, gaveUp]),
    [
      ['update.resume_failed', 1, false],
      ['update.resume_failed', 2, false],
      ['update.resumed', 3, undefined],
    ],
  );
  assert.equal(await launcher.stop(), 0);
});

test('resume gives up after bounded attempts and logs the last failure', async (t) => {
  const f = await fixture(t);
  const logs = launcherLogs(t);
  await f.flag('skip-boot');
  await f.flag('resume-fail', '100');
  await f.switching('switching');
  const launcher = f.launch();
  await f.until(() =>
    logs.some(
      ({ event, gaveUp }) => event === 'update.resume_failed' && gaveUp,
    ),
  );
  const failures = logs.filter(({ event }) => event === 'update.resume_failed');
  assert.equal(failures.length, 6);
  // The log keeps the full error with its stack, not only the message.
  assert.match(
    String(failures.at(-1)?.reason),
    /^Error: gateway is still starting\n\s+at /,
  );
  assert.equal(
    (await f.events()).filter(({ event }) => event === 'resume').length,
    6,
  );
  assert.equal(await launcher.stop(), 0);
});

test(
  'a backup failure clears the handoff and reports after restarting the gateway',
  { timeout: 20_000 },
  async (t) => {
    const f = await fixture(t);
    const logs = launcherLogs(t);
    await f.flag('approve');
    await f.flag('backup-error');
    const launcher = f.launch();
    const result = await f.until((events) =>
      events.find(
        ({ event, body }) =>
          event === 'report' && body?.report?.kind === 'deploy_failed',
      ),
    );
    assert.equal(result.body?.approvalId, 'card');
    assert.equal(result.body?.report?.kind, 'deploy_failed');
    assert.equal(result.body.report.step, 'backup');
    const logged = logs.find(({ event }) => event === 'update.deploy_failed');
    assert.equal(logged?.step, 'backup');
    assert.match(String(logged?.reason), /\n\s+at /);
    assert.equal(await readlink(f.current), 'slots/a');
    assert.equal(
      (await f.events()).filter(({ event }) => event === 'hello').length,
      2,
    );
    await assert.rejects(readFile(f.switchPath), { code: 'ENOENT' });
    await assert.rejects(readFile(join(f.app, 'failed', to)), {
      code: 'ENOENT',
    });
    assert.equal(await launcher.stop(), 0);
  },
);

test(
  'healthy new launcher removes the handoff, cleans the old slot and replies',
  { timeout: 20_000 },
  async (t) => {
    const f = await fixture(t);
    await f.switching('switching');
    const launcher = f.launch();
    const result = await f.until((events) =>
      events.find(({ event }) => event === 'report'),
    );
    assert.deepEqual(result.body?.report, { kind: 'updated', sha: to });
    assert.ok(
      (await f.events()).some(
        ({ event, slot }) => event === 'clean' && slot === 'a',
      ),
    );
    const hello = (await f.events()).find(({ event }) => event === 'hello');
    assert.equal(hello?.body?.bootloaderOutdated, true);
    // The gateway matches merges against the update source.
    assert.deepEqual(hello?.body?.source, {
      url: 'https://example.test/example/framework.git',
      branch: 'main',
    });
    await assert.rejects(readFile(f.switchPath), { code: 'ENOENT' });
    assert.equal(await launcher.stop(), 0);
  },
);

test(
  'failed health check saves the failed DB, restores the original and switches back',
  { timeout: 20_000 },
  async (t) => {
    const f = await fixture(t);
    await f.switching('switching');
    await f.flag('unhealthy');
    await f.flag('damage');
    const launcher = f.launch();
    assert.equal(await launcher.done, 75);
    assert.equal(await readlink(f.current), 'slots/a');
    const state: SwitchState = JSON.parse(await readFile(f.switchPath, 'utf8'));
    assert.equal(state.phase, 'rolling_back');
    const failure = {
      kind: 'schema_mismatch',
      logTail: 'fake gateway warning\n',
    };
    const reason = { kind: 'health_failed', failure };
    assert.deepEqual(state.healthFailure, failure);
    assert.deepEqual(
      JSON.parse(await readFile(join(f.app, 'failed', to), 'utf8')),
      reason,
    );
    assert.equal(f.contents(), 'before');
    assert.equal(f.contents(join(f.backups, 'failed.db')), 'new');
    await f.clear('unhealthy');
    await f.clear('damage');
    const rollback = f.launch();
    const result = await f.until((events) =>
      events.find(({ event }) => event === 'report'),
    );
    assert.deepEqual(result.body?.report, {
      kind: 'rolled_back',
      reason,
      sha: from,
    });
    assert.equal(await rollback.stop(), 0);
  },
);

test(
  'bootloader-initiated rollback restores the database and cleans the bad slot after health passes',
  { timeout: 20_000 },
  async (t) => {
    const f = await fixture(t);
    await f.switching('rolling_back');
    const launcher = f.launch();
    const result = await f.until((events) =>
      events.find(({ event }) => event === 'report'),
    );
    const reason = {
      kind: 'launcher_failed',
      detail: 'launcher exited with 9',
    };
    assert.deepEqual(result.body?.report, {
      kind: 'rolled_back',
      reason,
      sha: from,
    });
    assert.ok(
      (await f.events()).some(
        ({ event, slot }) => event === 'clean' && slot === 'b',
      ),
    );
    assert.deepEqual(
      JSON.parse(await readFile(join(f.app, 'failed', to), 'utf8')),
      reason,
    );
    assert.equal(f.contents(), 'before');
    await assert.rejects(readFile(f.switchPath), { code: 'ENOENT' });
    assert.equal(await launcher.stop(), 0);
  },
);

test(
  'an on-request check reports a known failed revision without proposing it',
  { timeout: 20_000 },
  async (t) => {
    const f = await fixture(t);
    await mkdir(join(f.app, 'failed'));
    await writeFile(
      join(f.app, 'failed', to),
      JSON.stringify({
        kind: 'health_failed',
        failure: { kind: 'schema_mismatch' },
      }),
    );
    const launcher = f.launch();
    await f.until((events) => events.some(({ id }) => id === 'boot'));
    await f.flag('request-check', 'task');
    const result = await f.until((events) =>
      events.find(({ event }) => event === 'report'),
    );
    assert.equal(result.body?.requesterTask, 'task');
    assert.deepEqual(result.body?.report, {
      kind: 'previously_failed',
      sha: to,
    });
    const response = await f.until((events) =>
      events.find(({ id }) => id === 'check'),
    );
    assert.deepEqual(response.body, { status: 'checked', latest: to });
    assert.ok(!(await f.events()).some(({ event }) => event === 'propose'));
    assert.equal(await launcher.stop(), 0);
  },
);

test(
  'an unhealthy rollback reports its stderr tail and leaves the gateway running',
  { timeout: 20_000 },
  async (t) => {
    const f = await fixture(t);
    await f.switching('rolling_back');
    await f.flag('unhealthy');
    const launcher = f.launch();
    const result = await f.until((events) =>
      events.find(({ event }) => event === 'report'),
    );
    assert.deepEqual(result.body?.report, {
      kind: 'rollback_unhealthy',
      failure: { kind: 'schema_mismatch', logTail: 'fake gateway warning\n' },
    });
    assert.ok(!(await f.events()).some(({ event }) => event === 'stop'));
    assert.equal(await launcher.stop(), 0);
    await assert.rejects(readFile(f.switchPath), { code: 'ENOENT' });
  },
);

test(
  'a status request cut off by the end of the health window keeps the last answer',
  { timeout: 20_000 },
  async (t) => {
    const f = await fixture(t);
    f.status.stall = true;
    await f.switching('rolling_back');
    await f.flag('unhealthy');
    const launcher = f.launch();
    const result = await f.until((events) =>
      events.find(({ event }) => event === 'report'),
    );
    assert.deepEqual(result.body?.report, {
      kind: 'rollback_unhealthy',
      failure: { kind: 'schema_mismatch', logTail: 'fake gateway warning\n' },
    });
    assert.ok(f.status.unanswered >= 1);
    assert.equal(await launcher.stop(), 0);
  },
);

test(
  'new launcher rebuilds a previously checked idle slot after restart',
  { timeout: 20_000 },
  async (t) => {
    const f = await fixture(t);
    await f.flag('deny');
    const first = f.launch();
    const response = await f.until((events) =>
      events.find(({ id }) => id === 'boot'),
    );
    assert.ok(response.body?.update);
    assert.equal(response.body.update.compareUrl, undefined);
    await f.until((events) => events.some(({ event }) => event === 'build'));
    // A repeat check sees the existing denial and leaves the built slot idle.
    await delay(100);
    await f.flag('request-check', 'task');
    await f.until(
      (events) =>
        events.filter(({ event }) => event === 'propose').length === 2,
    );
    const later = (await f.events())
      .filter(({ event }) => event === 'propose')
      .at(-1);
    assert.equal(later?.body?.boot, false);
    assert.equal(
      (await f.events()).filter(({ event }) => event === 'card').length,
      1,
    );
    assert.equal(
      (await f.events()).filter(({ event }) => event === 'build').length,
      1,
    );
    assert.equal(await first.stop(), 0);
    await f.clear('deny');
    await f.flag('approve');
    const second = f.launch();
    assert.equal(await second.done, 75);
    assert.equal(
      (await f.events()).filter(({ event }) => event === 'build').length,
      2,
    );
    assert.equal(await readlink(f.current), 'slots/b');
  },
);

test(
  'a requested check tells the gateway which task asked for the update without waiting for its answer',
  { timeout: 20_000 },
  async (t) => {
    const f = await fixture(t);
    await f.flag('skip-boot');
    await f.flag('auto');
    await f.flag('build-error');
    await f.flag('hold-watch');
    const launcher = f.launch();
    await f.until((events) => events.some(({ event }) => event === 'hello'));
    await f.flag('request-check', 'task-1');
    const report = await f.until((events) =>
      events.find(
        ({ event, body }) =>
          event === 'report' && body?.report?.kind === 'build_failed',
      ),
    );
    assert.equal(report.body?.approvalId, 'card');
    const events = await f.events();
    const watch = events.filter(({ event }) => event === 'watch');
    assert.deepEqual(
      watch.map(({ body }) => body),
      [{ approvalId: 'card', requesterTasks: ['task-1'] }],
    );
    // The unanswered watch did not hold the build or its report.
    assert.ok(
      events.indexOf(watch[0]!) <
        events.findIndex(({ event }) => event === 'build'),
    );
    assert.equal(await launcher.stop(), 0);
  },
);

test(
  'a check requested while an update builds adds its task to that update without a report to its chat',
  { timeout: 20_000 },
  async (t) => {
    const f = await fixture(t);
    await f.flag('skip-boot');
    await f.flag('auto');
    await f.flag('hold-build');
    await f.flag('build-error');
    const launcher = f.launch();
    await f.until((events) => events.some(({ event }) => event === 'hello'));
    await f.flag('request-check', 'task-1');
    await f.until((events) => events.some(({ event }) => event === 'build'));
    await f.flag('request-check', 'task-2');
    const busy = await f.until((events) =>
      events
        .filter(({ event, id }) => event === 'response' && id === 'check')
        .at(1),
    );
    assert.deepEqual(busy.body, { status: 'busy', latest: to });
    await f.until((events) =>
      events.some(
        ({ event, body }) =>
          event === 'watch' && body?.requesterTasks?.[0] === 'task-2',
      ),
    );
    // The busy result tells the agent; the chat gets no separate notice.
    assert.ok(
      (await f.events()).every(
        ({ event, body }) =>
          event !== 'report' || body?.requesterTask !== 'task-2',
      ),
    );
    await f.clear('hold-build');
    await f.until((events) =>
      events.some(
        ({ event, body }) =>
          event === 'report' && body?.report?.kind === 'build_failed',
      ),
    );
    assert.deepEqual(
      (await f.events())
        .filter(({ event }) => event === 'watch')
        .map(({ body }) => body),
      [
        { approvalId: 'card', requesterTasks: ['task-1'] },
        { approvalId: 'card', requesterTasks: ['task-2'] },
      ],
    );
    assert.equal(await launcher.stop(), 0);
  },
);

test(
  'checks asked without a task while an update runs add one check after it',
  { timeout: 20_000 },
  async (t) => {
    const f = await fixture(t);
    const logs = launcherLogs(t);
    await f.flag('skip-boot');
    await f.flag('auto');
    await f.flag('hold-build');
    await f.flag('build-error');
    const launcher = f.launch();
    await f.until((events) => events.some(({ event }) => event === 'hello'));
    const answered = (count: number) =>
      f.until(
        (events) =>
          events.filter(
            ({ event, id }) => event === 'response' && id === 'check',
          ).length === count,
      );
    await f.flag('request-check');
    await f.until((events) => events.some(({ event }) => event === 'build'));
    await answered(1);
    // Two merges land while the update builds.
    await f.flag('request-check');
    await answered(2);
    await f.flag('request-check');
    await answered(3);
    const checked = () =>
      logs.filter(({ event }) => event === 'update.check').length;
    assert.equal(checked(), 1);
    await f.clear('hold-build');
    await f.until((events) =>
      events.some(
        ({ event, body }) =>
          event === 'report' && body?.report?.kind === 'build_failed',
      ),
    );
    const deadline = Date.now() + 8_000;
    while (checked() < 2 && Date.now() < deadline) await delay(10);
    await delay(200);
    assert.equal(checked(), 2);
    // No chat asked, so no task is reported or watched.
    const events = await f.events();
    assert.ok(events.every(({ event }) => event !== 'watch'));
    assert.ok(
      events.every(
        ({ event, body }) => event !== 'report' || !body?.requesterTask,
      ),
    );
    assert.equal(await launcher.stop(), 0);
  },
);

test(
  'an update that a periodic check found has no task to watch it',
  { timeout: 20_000 },
  async (t) => {
    const f = await fixture(t);
    await f.flag('skip-boot');
    await f.flag('periodic');
    await f.flag('auto');
    await f.flag('build-error');
    const launcher = f.launch('origin', 70);
    await f.until((events) =>
      events.some(
        ({ event, body }) =>
          event === 'report' && body?.report?.kind === 'build_failed',
      ),
    );
    assert.ok((await f.events()).every(({ event }) => event !== 'watch'));
    assert.equal(await launcher.stop(), 0);
  },
);

async function buildSteps(t: TestContext, flags: string[]) {
  const f = await fixture(t);
  for (const flag of flags) await f.flag(flag);
  const releases = new Releases(
    f.app,
    f.workspace,
    'origin',
    'main',
    new AbortController().signal,
  );
  const result = await releases.build('b', to);
  const steps = (await f.events())
    .map(({ event }) => event)
    .filter((event) =>
      ['build', 'check', 'fetch-notes', 'install', 'update-runtimes'].includes(
        event,
      ),
    );
  return { result, steps };
}

test('a build reuses a recorded full check of the tree: install and build only', async (t) => {
  const { result, steps } = await buildSteps(t, []);
  assert.deepEqual(result, { checkReused: true });
  assert.deepEqual(steps, [
    'fetch-notes',
    'install',
    'build',
    'update-runtimes',
  ]);
});

test('a build without a recorded pass runs the full check', async (t) => {
  const { result, steps } = await buildSteps(t, ['unchecked']);
  assert.deepEqual(result, { checkReused: false });
  // The check ends with the build, so the build does not run twice.
  assert.deepEqual(steps, [
    'fetch-notes',
    'install',
    'check',
    'update-runtimes',
  ]);
});

test('a build whose notes fetch fails runs the full check', async (t) => {
  const { result, steps } = await buildSteps(t, ['notes-fetch-error']);
  assert.equal(result.checkReused, false);
  assert.match(result.notesError ?? '', /couldn't find remote ref/);
  assert.deepEqual(steps, [
    'fetch-notes',
    'install',
    'check',
    'update-runtimes',
  ]);
});

test('a build runs the release CLI to update plugin runtimes in its slot for the workspace', async (t) => {
  const f = await fixture(t);
  const releases = new Releases(
    f.app,
    f.workspace,
    'origin',
    'main',
    new AbortController().signal,
  );
  await releases.build('b', to);
  const run = (await f.events()).find(
    ({ event }) => event === 'update-runtimes',
  );
  assert.equal(run?.slot, 'b');
  assert.equal(run?.workspace, f.workspace);
  assert.match(String(run?.nodeOptions), /--conditions=production/u);
});

test('a failed runtime update is reported but does not fail the build', async (t) => {
  const { result, steps } = await buildSteps(t, ['runtimes-error']);
  assert.equal(result.checkReused, true);
  assert.match(
    result.runtimesError ?? '',
    /browser-chromium: download failed/u,
  );
  assert.deepEqual(steps, [
    'fetch-notes',
    'install',
    'build',
    'update-runtimes',
  ]);
});
