import type { AgentRequest, SandboxSpec } from '@tsugimori/plugin-sdk';

import { adapterDirectory } from '@tsugimori/plugin-sdk';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { test, type TestContext } from 'node:test';

import { LocalSandbox } from '../../../plugins/exec-local-sandbox/src/index.ts';
import { sandboxSpec } from '../src/executions.ts';
import { GuidedSetup, PluginRegistry } from '../src/index.ts';

const id = 'telegram-main';
const areas = ['home', 'media', 'state'] as const;

async function workspaceWithAdapterFiles(t: TestContext) {
  const workspace = await realpath(
    await mkdtemp(join(tmpdir(), 'tsugimori-adapter-isolation-')),
  );
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const files = [];
  for (const area of areas) {
    const directory = adapterDirectory(workspace, id, area);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, 'secret.txt');
    await writeFile(file, `private ${area}`, { mode: 0o600 });
    files.push(file);
  }
  const workdir = join(workspace, 'chats', id, 'room');
  await mkdir(workdir, { recursive: true });
  await writeFile(join(workspace, 'tsugimori.json'), '{}');
  return { files, workdir, workspace };
}

function denies(spec: Pick<SandboxSpec, 'denyRead'>, path: string) {
  return spec.denyRead.some((denied) => {
    const rest = relative(denied, path);
    return !rest.startsWith('..') && !isAbsolute(rest);
  });
}

/** The guided setup test turn runs an agent with the summary purpose and its own sandbox. */
async function summarySandbox(workspace: string) {
  let request: AgentRequest | undefined;
  const registry = new PluginRegistry([
    {
      name: 'probe',
      agents: {
        probe: ({ id: agentId }) => ({
          id: agentId,
          kind: 'probe',
          loop: 'external',
          async *run(next) {
            request = next;
            yield { type: 'text.final', text: 'pong' };
          },
        }),
      },
      setupSteps: [
        {
          id: 'test',
          title: 'Test the agent',
          asks: [],
          async run(ctx) {
            await ctx.testTurn();
          },
        },
      ],
    },
  ]);
  const store = new SqliteStore(':memory:');
  try {
    await new GuidedSetup({ registry, store, workspace }).run(
      { mode: 'add', category: 'agent', kind: 'probe', id: 'probe' },
      {
        signal: AbortSignal.timeout(5_000),
        prompt: async () => assert.fail('Unexpected prompt'),
        show: async () => {},
      },
    );
  } finally {
    store.close();
  }
  assert.equal(request?.purpose, 'summary');
  assert.ok(request.sandbox);
  return request.sandbox;
}

test('exec and summary sandboxes deny every adapter home, media and state directory', async (t) => {
  const { files, workdir, workspace } = await workspaceWithAdapterFiles(t);
  const exec = sandboxSpec(workspace, workdir);
  const summary = await summarySandbox(workspace);
  for (const spec of [exec, summary]) {
    assert.ok(spec.denyRead.includes(join(workspace, 'data', 'adapters')));
    for (const file of files) assert.ok(denies(spec, file), file);
  }
});

test('a bubblewrap sandbox cannot read adapter home, media or state files', async (t) => {
  const probe = spawnSync('bwrap', [
    '--unshare-user',
    '--ro-bind',
    '/',
    '/',
    '--',
    '/bin/true',
  ]);
  if (probe.status !== 0) {
    t.skip('bubblewrap with user namespaces is unavailable');
    return;
  }
  const { files, workdir, workspace } = await workspaceWithAdapterFiles(t);
  const sandbox = new LocalSandbox();
  for (const spec of [
    sandboxSpec(workspace, workdir),
    { ...(await summarySandbox(workspace)), workdir, writable: [workdir] },
  ]) {
    const env = await sandbox.prepare(spec, t.signal);
    t.after(() => sandbox.discard(env));
    for (const file of files) {
      const result = await sandbox.run(env, {
        argv: ['/bin/cat', file],
        network: { mode: 'none' },
      });
      assert.notEqual(result.exitCode, 0, file);
      assert.equal(result.stdout, '');
    }
  }
});
