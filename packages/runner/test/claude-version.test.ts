import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createBackend, imageTag } from '../src/backends.ts';
import {
  ContainerClaudeCli,
  readClaudeCliVersion,
} from '../src/claude-version.ts';
import { parseRunnerConfig, runnerPaths } from '../src/config.ts';
import { claudeCodeVersion } from '../src/image.ts';
import { until } from './helpers.ts';

/**
 * A fake podman whose images exist once built: `build` fails while the
 * `fail-build` file exists, and `run` and `rm` keep the container's label in
 * `inspect`, as a real engine would.
 */
async function fakeEngine(t: { after: (fn: () => void) => void }) {
  const root = await mkdtemp(join(tmpdir(), 'tsugimori-cli-engine-'));
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(join(root, 'built'), '');
  await writeFile(
    join(bin, 'podman'),
    [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> '${root}/calls'`,
      'case "$1" in',
      `  image) grep -qx "$3" '${root}/built' ;;`,
      `  build) [ -e '${root}/fail-build' ] && { echo 'npm ERR! 404 Not Found' >&2; exit 1; }; echo "$3" >> '${root}/built' ;;`,
      `  inspect) [ -f '${root}/inspect' ] && cat '${root}/inspect' && exit 0; exit 1 ;;`,
      `  run) printf '%s\\n' "$@" | sed -n 's/^tsugimori.image=//p' | sed 's/$/ true/' > '${root}/inspect' ;;`,
      `  rm) rm -f '${root}/inspect' ;;`,
      '  exec) exit 0 ;;',
      'esac',
      '',
    ].join('\n'),
  );
  await chmod(join(bin, 'podman'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path ?? ''}`;
  t.after(() => {
    process.env.PATH = path;
  });
  await mkdir(join(root, 'app'));
  return root;
}

/** The image tag the fake container runs. */
async function containerTag(root: string) {
  return (await readFile(join(root, 'inspect'), 'utf8')).split('@')[0];
}

async function calls(root: string) {
  return (await readFile(join(root, 'calls'), 'utf8'))
    .trimEnd()
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(' ')[0]);
}

const log = () => {};

function containerRunner(
  root: string,
  turns: { running: boolean },
  stored?: string,
) {
  const paths = runnerPaths(join(root, 'runner'));
  const config = parseRunnerConfig({
    gateway: { url: 'wss://x', runnerId: 'runner', token: 't' },
    git: { name: 'n', email: 'e' },
  });
  let changes = 0;
  const cli: ContainerClaudeCli = new ContainerClaudeCli({
    paths,
    log,
    backend: () => backend,
    turnRunning: () => turns.running,
    ...(stored && { stored }),
  });
  cli.onChange(() => (changes += 1));
  const backend = createBackend('podman', {
    config,
    paths,
    codeMount: join(root, 'app'),
    claudeVersion: () => cli.wanted,
    onImage: () => cli.imageSettled(),
    turnRunning: () => turns.running,
  });
  return { backend, changes: () => changes, cli, paths };
}

test('a container runner builds the gateway’s Claude CLI version in the background and switches once no turn runs', async (t) => {
  const root = await fakeEngine(t);
  const turns = { running: false };
  const { backend, changes, cli, paths } = containerRunner(root, turns);
  // Before the gateway sent a version, the image has the bundled fallback.
  await backend.ensure();
  const fallback = imageTag([], claudeCodeVersion);
  assert.equal(await containerTag(root), fallback);
  // A version arrives while a turn runs: the image is built at once, the
  // container and its turn are kept.
  turns.running = true;
  await cli.follow('9.9.10');
  const next = imageTag([], '9.9.10');
  await until(async () =>
    (await readFile(join(root, 'built'), 'utf8')).includes(next),
  );
  await until(() => changes() > 0);
  await backend.exec('true');
  await cli.settle();
  assert.equal(await containerTag(root), fallback);
  assert.equal(backend.image?.switchPending(), true);
  assert.equal(cli.error(), undefined);
  // The turn ended: the next check switches without waiting for a job.
  turns.running = false;
  await cli.settle();
  assert.equal(await containerTag(root), next);
  assert.equal(backend.image?.switchPending(), false);
  assert.equal(await readClaudeCliVersion(paths), '9.9.10');
});

test('a failed image build keeps jobs on the previous image, reports cliError and is tried again', async (t) => {
  const root = await fakeEngine(t);
  const turns = { running: false };
  const { backend, changes, cli } = containerRunner(root, turns);
  await cli.follow('9.9.10');
  await backend.ensure();
  const good = imageTag([], '9.9.10');
  assert.equal(await containerTag(root), good);
  await writeFile(join(root, 'fail-build'), '');
  const before = changes();
  await cli.follow('9.9.11');
  await until(() => changes() > before);
  assert.match(
    cli.error() ?? '',
    /Claude CLI 9\.9\.11 failed to build: .*404/s,
  );
  // Jobs keep running on the old image; the failed build is not repeated on
  // every use.
  await writeFile(join(root, 'calls'), '');
  assert.equal((await backend.exec('true')).code, 0);
  assert.equal(await containerTag(root), good);
  assert.ok(!(await calls(root)).includes('build'));
  assert.equal(backend.image?.switchPending(), false);
  // The hourly check tries again.
  await rm(join(root, 'fail-build'));
  await cli.settle(true);
  await until(
    () => cli.error() === undefined && !backend.image?.switchPending(),
  );
  await until(
    async () => (await containerTag(root)) === imageTag([], '9.9.11'),
  );
});

test('a restarted container runner keeps the stored version without building again', async (t) => {
  const root = await fakeEngine(t);
  const first = containerRunner(root, { running: false });
  await first.cli.follow('9.9.10');
  await first.backend.ensure();
  const stored = await readClaudeCliVersion(first.paths);
  assert.equal(stored, '9.9.10');
  await writeFile(join(root, 'calls'), '');
  const second = containerRunner(root, { running: false }, stored);
  await second.backend.ensure();
  assert.deepEqual(await calls(root), ['inspect', 'image']);
  assert.equal(await containerTag(root), imageTag([], '9.9.10'));
  // The same version again, as each reconnect's welcome sends it, builds
  // and recreates nothing.
  await writeFile(join(root, 'calls'), '');
  await second.cli.follow('9.9.10');
  await second.backend.ensure();
  assert.deepEqual(await calls(root), ['image', 'inspect', 'image']);
  assert.equal(await containerTag(root), imageTag([], '9.9.10'));
});

test('the bundled version sent by the gateway builds nothing new', async (t) => {
  const root = await fakeEngine(t);
  const { backend, cli } = containerRunner(root, { running: false });
  await backend.ensure();
  await writeFile(join(root, 'calls'), '');
  await cli.follow(claudeCodeVersion);
  await backend.ensure();
  assert.ok(!(await calls(root)).includes('build'));
  assert.ok(!(await calls(root)).includes('run'));
  assert.equal(await containerTag(root), imageTag([], claudeCodeVersion));
});
