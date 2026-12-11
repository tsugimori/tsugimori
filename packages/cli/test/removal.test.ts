import type { TestContext } from 'node:test';

import { loadSettings } from '@tsugimori/config';
import { PluginRegistry } from '@tsugimori/core';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { main } from '../src/index.ts';
import {
  activateGatewayLogin,
  listenForRemoval,
  readGatewayWebhook,
} from '../src/removal.ts';

/** Host programs count as installed, so checks do not depend on this machine. */
const present = async (program: string) => `/usr/bin/${program}`;

async function workspace(t: TestContext, kind: string, long = false) {
  const parent = await mkdtemp(join(tmpdir(), 'tsm-remove-cli-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = long ? join(parent, 'workspace-'.repeat(12)) : parent;
  if (long) await mkdir(root);
  await writeFile(
    join(root, 'tsugimori.json'),
    JSON.stringify({
      platforms: [
        {
          id: `${kind}-old`,
          kind,
          enabled: kind !== 'telegram',
          tokenEnv: 'OLD_TEST_TOKEN',
        },
      ],
    }),
  );
  return root;
}

function removeFromShell(
  root: string,
  answer: string,
  args: string[] = [],
  id = 'fake-old',
) {
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  return new Promise<string>((resolve, reject) => {
    const processHandle = spawn(process.execPath, [
      cli,
      'remove',
      'platform',
      id,
      '--dir',
      root,
      ...args,
    ]);
    let output = '';
    let error = '';
    processHandle.stdout.setEncoding('utf8').on('data', (text: string) => {
      output += text;
    });
    processHandle.stderr.setEncoding('utf8').on('data', (text: string) => {
      error += text;
    });
    processHandle.on('error', reject);
    processHandle.on('close', (code) => {
      if (code) reject(new Error(error));
      else resolve(output);
    });
    processHandle.stdin.end(answer);
  });
}

test('CLI prints the plan, accepts an interactive cancellation and supports --yes', async (t) => {
  // Each CLI process takes a while to start, so both run at once in
  // identical workspaces.
  const [kept, root] = await Promise.all([
    workspace(t, 'telegram'),
    workspace(t, 'telegram'),
  ]);
  const [cancelled, removed] = await Promise.all([
    removeFromShell(kept, 'no\n', [], 'telegram-old'),
    removeFromShell(root, '', ['--yes'], 'telegram-old'),
  ]);
  assert.match(cancelled, /Removal plan/);
  assert.match(cancelled, /Type yes to delete/);
  assert.match(cancelled, /Removal cancelled/);
  assert.equal(
    JSON.parse(await readFile(join(kept, 'tsugimori.json'), 'utf8'))
      .platforms[0]?.id,
    'telegram-old',
  );
  assert.match(removed, /Removal plan/);
  assert.match(removed, /Removed platform telegram-old/);
  assert.doesNotMatch(removed, /Type yes to delete/);
  assert.deepEqual((await loadSettings(root)).platforms, []);
  assert.equal((await readdir(join(root, 'data', 'backups'))).length, 1);
});

test('CLI removal in a running workspace waits for the gateway to stop the adapter', async (t) => {
  const root = await workspace(t, 'fake', process.platform === 'linux');
  const active = Promise.withResolvers<void>();
  const stops: string[] = [];
  const registry: PluginRegistry = new PluginRegistry([
    {
      name: 'fake',
      adapters: {
        fake: ({ id }) => ({
          capabilities: {},
          id,
          kind: 'fake',
          async start() {
            active.resolve();
          },
          async stop() {
            assert.equal(
              (await loadSettings(root, registry)).platforms[0]?.id,
              id,
            );
            stops.push(id);
          },
          async send() {
            return { messageId: 'fake' };
          },
        }),
      },
    },
  ]);
  const logs = t.mock.method(console, 'log', () => {});
  const daemon = main(['start', root], registry, {
    findProgram: present,
    runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
  });
  try {
    await Promise.race([active.promise, daemon]);
    assert.ok(
      (await lstat(join(root, 'data', 'run', 'gateway.sock'))).isSocket(),
    );
    await assert.rejects(lstat(join(root, 'data', '.remove')), {
      code: 'ENOENT',
    });
    await assert.rejects(lstat(join(root, 'runtime')), { code: 'ENOENT' });
    assert.deepEqual(await readGatewayWebhook(root, 'fake-old'), {
      attached: true,
      paths: [],
      status: { state: 'unconfigured' },
    });
    await main(
      ['remove', 'platform', 'fake-old', '--dir', root, '--yes'],
      registry,
    );
    assert.deepEqual(stops, ['fake-old']);
    assert.match(
      String(logs.mock.calls.at(-1)?.arguments[0]),
      /Detached the instance/,
    );
    assert.deepEqual((await loadSettings(root, registry)).platforms, []);
  } finally {
    process.emit('SIGTERM', 'SIGTERM');
    await daemon;
  }
});

test('CLI login activation writes inside the running gateway config update', async (t) => {
  const root = await workspace(t, 'fake');
  const target = { category: 'platform', id: 'fake-old' } as const;
  const order: string[] = [];
  const close = await listenForRemoval(root, {
    plan: async () => assert.fail('Login activation must not plan a removal'),
    execute: async () => assert.fail('Login activation must not remove'),
    async activateLogin({ id }, restoring, write) {
      order.push(`reload ${id} restoring=${restoring}`);
      try {
        order.push(`changed=${await write()}`);
      } catch (error) {
        order.push(`failed: ${(error as Error).message}`);
        throw error;
      }
      order.push('reloaded');
    },
  });
  try {
    assert.equal(
      await activateGatewayLogin(
        root,
        target,
        AbortSignal.timeout(5_000),
        async () => {
          order.push('write');
          return true;
        },
      ),
      true,
    );
    assert.equal(
      await activateGatewayLogin(root, target, undefined, async () => {
        order.push('restore');
        return false;
      }),
      true,
    );
    await assert.rejects(
      activateGatewayLogin(root, target, undefined, async () => {
        throw new Error('disk full');
      }),
      /disk full/,
    );
    assert.deepEqual(order, [
      'reload fake-old restoring=false',
      'write',
      'changed=true',
      'reloaded',
      'reload fake-old restoring=true',
      'restore',
      'changed=false',
      'reloaded',
      'reload fake-old restoring=true',
      'failed: The setup could not save the login.',
    ]);
  } finally {
    await close();
  }

  // Without a running gateway the login is still written.
  let written = false;
  assert.equal(
    await activateGatewayLogin(root, target, undefined, async () => {
      written = true;
      return true;
    }),
    false,
  );
  assert.equal(written, true);
});

test('CLI doctor rechecks startup tool health through the running gateway', async (t) => {
  const root = await workspace(t, 'fake');
  const started = Promise.withResolvers<void>();
  const checked: boolean[] = [];
  let healthy = false;
  const registry = new PluginRegistry([
    {
      name: 'fake',
      adapters: {
        fake: ({ id }) => ({
          capabilities: {},
          id,
          kind: 'fake',
          async start() {},
          async stop() {},
          async send() {
            return { messageId: 'fake' };
          },
        }),
      },
    },
    {
      name: 'doctor-fixture',
      createTaskTools: () => ({ tools: [] }),
      checks({ startup }) {
        checked.push(startup === true);
        return [
          {
            id: 'fixture',
            title: 'Doctor fixture',
            detail: 'Fake check',
            startup: true,
            status: healthy ? 'ok' : 'fail',
          },
        ];
      },
      hooks: {
        'gateway.started': { mode: 'async', run: () => started.resolve() },
      },
    },
  ]);
  const log = t.mock.method(console, 'log', () => {});
  const daemon = main(['start', root], registry, {
    findProgram: present,
    runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
  });
  try {
    await Promise.race([started.promise, daemon]);
    healthy = true;
    assert.equal(await main(['doctor', root, '--json'], registry), 0);
    assert.deepEqual(checked, [true, false]);
    assert.match(
      String(log.mock.calls.at(-1)?.arguments[0]),
      /plugin\/doctor-fixture/u,
    );
  } finally {
    process.emit('SIGTERM', 'SIGTERM');
    await daemon;
  }
});
