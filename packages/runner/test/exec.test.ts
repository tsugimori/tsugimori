import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import type { RunnerConfig } from '../src/config.ts';

import { createBackend } from '../src/backends.ts';
import { runnerPaths } from '../src/config.ts';
import { DirectRuns, type ExecRequest, execScript } from '../src/exec.ts';
import { Redactor } from '../src/redact.ts';
import { until } from './helpers.ts';

/**
 * A stand-in for ssh: prints each argument on its own line and whether it
 * had any input, then acts on the remote command (the last argument).
 */
const fakeSsh = `#!/bin/sh
for arg in "$@"; do printf 'arg:%s\\n' "$arg"; done
if IFS= read -r line; then echo "stdin:$line"; else echo 'stdin:none'; fi
for last in "$@"; do :; done
case "$last" in
  big) head -c 70000 /dev/zero | tr '\\0' x ;;
  key) printf '%s\\n' 'token runner-secret-value' '-----BEGIN OPENSSH PRIVATE KEY-----' 'b3BlbnNzaC1rZXktdjEAAAAA' '-----END OPENSSH PRIVATE KEY-----' 'after' ;;
  cutkey) head -c 65000 /dev/zero | tr '\\0' y; printf '\\n%s\\n' '-----BEGIN OPENSSH PRIVATE KEY-----'; head -c 4000 /dev/zero | tr '\\0' Q ;;
  sleep) echo $$ > "$FAKE_PID"; exec sleep 30 ;;
  *) echo "out:$last"; echo "err:$last" >&2; exit 3 ;;
esac
`;

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'tsugimori-exec-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ssh = join(root, 'ssh');
  await writeFile(ssh, fakeSsh);
  await chmod(ssh, 0o755);
  const paths = runnerPaths(join(root, 'runner'));
  const config = { isolation: ['host'] } as RunnerConfig;
  const redactor = new Redactor();
  redactor.add('runner-secret-value');
  const pidFile = join(root, 'remote.pid');
  const runs = new DirectRuns({
    backend: createBackend('host', { config, paths, codeMount: '' }),
    env: async () => ({ FAKE_PID: pidFile }),
    // A run that times out ends sooner than after the protocol's 1 s, still
    // long enough for the fake ssh to start under load.
    minTimeoutMs: 500,
    pidDir: root,
    redact: redactor.redact,
    sshCommand: () =>
      `${ssh} -i /keys/id_ed25519 -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`,
  });
  let n = 0;
  const request = (
    command: string,
    extra: Partial<ExecRequest> = {},
  ): ExecRequest => ({
    type: 'runner.exec',
    requestId: `r${++n}`,
    destination: 'openclaw@10.0.0.3',
    command,
    timeoutMs: 60_000,
    ...extra,
  });
  return { pidFile, request, root, runs };
}

test('a direct run builds the ssh command itself and returns stdout, stderr and the exit code', async (t) => {
  const f = await setup(t);
  const result = await f.runs.run(
    f.request('uptime; echo "$HOME" | wc -c', { port: 2222 }),
  );
  assert.equal(result.exitCode, 3);
  assert.equal(result.timedOut, false);
  assert.deepEqual(result.stdout.split('\n'), [
    'arg:-i',
    'arg:/keys/id_ed25519',
    'arg:-o',
    'arg:IdentitiesOnly=yes',
    'arg:-o',
    'arg:StrictHostKeyChecking=accept-new',
    'arg:-o',
    'arg:BatchMode=yes',
    'arg:-T',
    'arg:-p',
    'arg:2222',
    'arg:--',
    'arg:openclaw@10.0.0.3',
    // The remote command stays one argument after `--`.
    'arg:uptime; echo "$HOME" | wc -c',
    'stdin:none',
    'out:uptime; echo "$HOME" | wc -c',
    '',
  ]);
  assert.equal(result.stderr, 'err:uptime; echo "$HOME" | wc -c\n');
  assert.equal(result.stdoutBytes, Buffer.byteLength(result.stdout));
  assert.equal(result.stdoutTruncated, false);
});

test('the script quotes the destination and the command after --', () => {
  assert.equal(
    execScript({
      command: "it's $(id)",
      destination: 'me@host',
      pidFile: '/jobs/exec-1.pid',
      sshCommand: 'ssh -i /k',
      timeoutMs: 60_000,
    }),
    "echo $$ > '/jobs/exec-1.pid'\nexec timeout -k 2 62 ssh -i /k -o BatchMode=yes -T -- 'me@host' 'it'\\''s $(id)' < /dev/null",
  );
});

test('a direct run cuts each stream at 64 KiB and redacts secrets and private keys, also a cut-off key', async (t) => {
  const f = await setup(t);
  const big = await f.runs.run(f.request('big'));
  assert.equal(big.stdoutTruncated, true);
  assert.equal(big.stdoutBytes > 70_000, true);
  assert.equal(Buffer.byteLength(big.stdout), 64 * 1024);
  const key = await f.runs.run(f.request('key'));
  assert.match(key.stdout, /token \[REDACTED\]\n\[REDACTED\]\nafter\n$/u);
  assert.doesNotMatch(key.stdout, /b3BlbnNzaC1rZXk|runner-secret-value/u);
  const cut = await f.runs.run(f.request('cutkey'));
  assert.equal(cut.stdoutTruncated, true);
  assert.doesNotMatch(cut.stdout, /BEGIN|Q/u);
  assert.match(cut.stdout, /y\n\[REDACTED\]$/u);
});

test('a direct run past its timeout is killed and marked timed out', async (t) => {
  const f = await setup(t);
  const started = Date.now();
  const result = await f.runs.run(f.request('sleep', { timeoutMs: 500 }));
  assert.equal(result.timedOut, true);
  assert.ok(Date.now() - started < 10_000, `${Date.now() - started} ms`);
  const pid = Number(await readFile(f.pidFile, 'utf8'));
  await until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  });
  assert.equal(f.runs.size, 0);
});

test('at most two direct runs at once: a third fails at once; stopping ends both with an error', async (t) => {
  const f = await setup(t);
  const first = f.runs.run(f.request('sleep'));
  const second = f.runs.run(f.request('sleep'));
  await until(() => f.runs.size === 2);
  const started = Date.now();
  await assert.rejects(f.runs.run(f.request('uptime')), {
    code: 'exec_busy',
  });
  assert.ok(Date.now() - started < 1_000);
  assert.deepEqual(f.runs.abortAll('the runner is updating'), ['r1', 'r2']);
  // Both handlers are attached at once, so neither rejection goes unhandled.
  await Promise.all(
    [first, second].map((run) =>
      assert.rejects(run, {
        code: 'runner_stopping',
        message: 'The runner stopped the direct run: the runner is updating',
      }),
    ),
  );
  assert.equal(f.runs.size, 0);
});

test('a direct run refuses a destination that could become an ssh option', async (t) => {
  const f = await setup(t);
  for (const destination of ['-oProxyCommand=x', 'me@host -oX', 'host'])
    await assert.rejects(f.runs.run(f.request('uptime', { destination })), {
      code: 'bad_host',
    });
});
