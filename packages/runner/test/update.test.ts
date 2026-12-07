import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';

import {
  installedApp,
  RunnerUpdater,
  stablePath,
  type UpdaterDeps,
} from '../src/update.ts';
import { identity } from './helpers.ts';

const oldSha = 'a'.repeat(40);
const newSha = 'b'.repeat(40);

/** An installation: `app/repo.git`, slots `a` and `b` with the runner code, `current` → `a`. */
async function install() {
  const app = join(await mkdtemp(join(tmpdir(), 'tsugimori-update-')), 'app');
  await mkdir(join(app, 'repo.git'), { recursive: true });
  for (const slot of ['a', 'b'])
    await mkdir(join(app, 'slots', slot, 'packages', 'runner', 'dist'), {
      recursive: true,
    });
  await mkdir(join(app, 'slots', 'a', 'packages', 'cli', 'dist'), {
    recursive: true,
  });
  await writeFile(
    join(app, 'slots', 'a', 'packages', 'cli', 'dist', 'index.js'),
    '',
  );
  await symlink(join('slots', 'a'), join(app, 'current'));
  const code = join(app, 'slots', 'a', 'packages', 'runner', 'dist');
  return { app, code };
}

const current = async (app: string) =>
  basename(await realpath(join(app, 'current')));

function updater(app: string | undefined, extra: Partial<UpdaterDeps> = {}) {
  const logs: string[] = [];
  const stops: number[] = [];
  const builds: string[] = [];
  const updater = new RunnerUpdater({
    app,
    local: false,
    sha: oldSha,
    log: (_level, event) => logs.push(event),
    stop: (code) => stops.push(code),
    build: async (slot, sha) => {
      builds.push(`${basename(slot)} ${sha}`);
    },
    ...extra,
  });
  return { builds, logs, stops, updater };
}

test('an installation is found from the code and the service follows app/current', async () => {
  const { app, code } = await install();
  assert.equal(await installedApp(code), await realpath(app));
  const cli = join(code, '..', '..', 'cli', 'dist', 'index.js');
  assert.equal(
    await stablePath(cli, code),
    join(await realpath(app), 'current', 'packages', 'cli', 'dist', 'index.js'),
  );
  const loose = await mkdtemp(join(tmpdir(), 'tsugimori-checkout-'));
  assert.equal(await installedApp(loose), undefined);
  assert.equal(await stablePath('/x/cli.js', loose), '/x/cli.js');
  const { updater: plain, logs } = updater(undefined);
  assert.deepEqual(await plain.update({ sha: newSha }), { exit: false });
  assert.deepEqual(logs, ['runner.update_unavailable']);
});

test('the gateway-host runner exits only when app/current holds the gateway revision', async () => {
  const { app } = await install();
  const env = { ...process.env, ...identity };
  const slot = join(app, 'slots', 'a');
  execFileSync('git', ['init', '-q', slot], { env });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'chore: x'], {
    cwd: slot,
    env,
  });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: slot })
    .toString()
    .trim();
  const { updater: local, builds } = updater(app, { local: true });
  assert.deepEqual(await local.update({ sha: head }), { exit: true });
  assert.deepEqual(await local.update({ sha: newSha }), { exit: false });
  assert.deepEqual(builds, []);
});

test('a remote runner builds the spare slot, switches and reports after welcome', async () => {
  const { app } = await install();
  const old = updater(app);
  assert.deepEqual(await old.updater.update({ sha: newSha }), { exit: true });
  assert.deepEqual(old.builds, [`b ${newSha}`]);
  assert.equal(await current(app), 'b');
  const fresh = updater(app, { sha: newSha });
  assert.equal(await fresh.updater.start(), false);
  assert.deepEqual(await fresh.updater.welcomed(), {
    type: 'runner.update',
    fromSha: oldSha,
    toSha: newSha,
    ok: true,
  });
  assert.equal(await fresh.updater.welcomed(), undefined);
  await assert.rejects(access(join(app, 'runner-switch.json')));
  assert.deepEqual(fresh.stops, []);
});

test('a new revision that never reaches welcome is switched back and reported by the old one', async () => {
  const { app } = await install();
  await updater(app).updater.update({ sha: newSha });
  const fresh = updater(app, { sha: newSha, healthMs: 50 });
  assert.equal(await fresh.updater.start(), false);
  for (let i = 0; i < 100 && !fresh.stops.length; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(fresh.stops, [75]);
  assert.equal(await current(app), 'a');
  const back = updater(app);
  assert.equal(await back.updater.start(), false);
  const report = await back.updater.welcomed();
  assert.equal(report?.ok, false);
  assert.match(report?.error ?? '', /within 2 minutes/u);
  // The failed revision is not built again.
  assert.deepEqual(await back.updater.update({ sha: newSha }), { exit: false });
  assert.deepEqual(back.builds, []);
});

test('a revision restarted after its health window switches back at once', async () => {
  const { app } = await install();
  await updater(app).updater.update({ sha: newSha });
  const record = JSON.parse(
    await readFile(join(app, 'runner-switch.json'), 'utf8'),
  ) as object;
  await writeFile(
    join(app, 'runner-switch.json'),
    JSON.stringify({ ...record, startedAt: 0 }),
  );
  const fresh = updater(app, { sha: newSha });
  assert.equal(await fresh.updater.start(), true);
  assert.equal(await current(app), 'a');
});

test('a failed build stays on the running slot and reports the output', async () => {
  const { app } = await install();
  const f = updater(app, {
    build: async () => {
      throw new Error('pnpm -s check failed:\n✖ 1 failing test');
    },
  });
  const result = await f.updater.update({ sha: newSha });
  assert.equal(result.exit, false);
  assert.equal(result.report?.type, 'runner.update');
  assert.match(
    (result.report as { error?: string }).error ?? '',
    /1 failing test/u,
  );
  assert.equal(await current(app), 'a');
  assert.deepEqual(f.logs, ['runner.update_building', 'runner.update_failed']);
});
