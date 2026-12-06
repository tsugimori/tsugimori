import type { ModelInfo } from '@anthropic-ai/claude-agent-sdk';

import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { ClaudeAgent } from '../src/index.ts';

type ClaudeQuery = NonNullable<
  ConstructorParameters<typeof ClaudeAgent>[0]['query']
>;
type QueryInput = Parameters<ClaudeQuery>[0];

function models(...values: string[]): ModelInfo[] {
  return values.map((value) => ({
    value,
    displayName: `Name for ${value}`,
    description: `Description for ${value}`,
    resolvedModel: `claude-${value}`,
  }));
}

function modelQuery(
  supportedModels: (input: QueryInput) => Promise<ModelInfo[]>,
  close = () => {},
): ClaudeQuery {
  return (input) =>
    Object.assign((async function* () {})(), {
      close,
      supportedModels: () => supportedModels(input),
    });
}

test('Claude reads model values in SDK order using an empty streaming prompt', async (t) => {
  const workspace = await realpath(
    await mkdtemp(join(tmpdir(), 'tsugimori-claude-models-')),
  );
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const home = join(workspace, 'claude-home');
  const close = t.mock.fn();
  const discovery = modelQuery(async ({ prompt, options }) => {
    assert.ok(typeof prompt !== 'string');
    assert.equal((await prompt[Symbol.asyncIterator]().next()).done, true);
    assert.equal(options?.cwd, workspace);
    assert.equal(options?.persistSession, false);
    assert.deepEqual(options?.tools, []);
    assert.deepEqual(options?.settingSources, []);
    assert.deepEqual(options?.skills, []);
    assert.equal(options?.strictMcpConfig, true);
    assert.equal(options?.permissionMode, 'default');
    assert.equal(options?.env?.CLAUDE_CONFIG_DIR, home);
    assert.equal(options?.env?.CLAUDE_SECURESTORAGE_CONFIG_DIR, home);
    assert.equal(options?.env?.ANTHROPIC_API_KEY, 'fake-key');
    assert.equal(options?.env?.CLAUDE_CODE_OAUTH_TOKEN, 'fake-token');
    assert.equal(close.mock.callCount(), 0);
    return models('fable', 'opus', 'fable', 'sonnet');
  }, close);
  const query = t.mock.fn(discovery);
  const agent = new ClaudeAgent({ query }, 'claude', 'fake-key', {
    home,
    token: 'fake-token',
    workspace,
  });

  assert.deepEqual(await agent.listModels(), ['fable', 'opus', 'sonnet']);
  assert.equal(close.mock.callCount(), 1);
  assert.equal(query.mock.callCount(), 1);
  assert.equal(agent.economyModel(), 'haiku');
  assert.equal(agent.reviewerModel(), 'haiku');
});

test('Claude warms the model cache once at startup and refreshes it in the background', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const logError = t.mock.fn<(event: string, error: unknown) => void>();
  const slow = Promise.withResolvers<ModelInfo[]>();
  const next = Promise.withResolvers<ModelInfo[]>();
  const replies = [
    Promise.resolve(models('sonnet')),
    slow.promise,
    next.promise,
    Promise.resolve(models('opus')),
  ];
  const query = t.mock.fn(modelQuery(() => replies.shift()!));
  const agent = new ClaudeAgent({ query }, 'claude', null, { logError });

  await agent.start();
  await setImmediate();
  assert.equal(query.mock.callCount(), 1);
  await agent.start();
  await setImmediate();
  assert.equal(query.mock.callCount(), 1);

  const cached = agent.listModels();
  t.mock.timers.tick(1_500);
  assert.deepEqual(await cached, ['sonnet']);
  assert.equal(query.mock.callCount(), 2);

  slow.resolve(models('fable'));
  await setImmediate();
  const refreshedCache = agent.listModels();
  t.mock.timers.tick(1_500);
  assert.deepEqual(await refreshedCache, ['fable']);
  assert.equal(query.mock.callCount(), 3);
  next.reject(new Error('Late SDK failure'));
  await setImmediate();
  assert.equal(logError.mock.callCount(), 1);
  assert.deepEqual(await agent.listModels(), ['opus']);
});

test('Claude starts without waiting for models and callers share the warm-up request', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slow = Promise.withResolvers<ModelInfo[]>();
  const query = t.mock.fn(modelQuery(() => slow.promise));
  const agent = new ClaudeAgent({ query }, 'claude', null);
  await agent.start();
  await setImmediate();
  assert.equal(query.mock.callCount(), 1);

  const first = agent.listModels();
  const second = agent.listModels();

  t.mock.timers.tick(2_000);
  await setImmediate();
  assert.equal(query.mock.callCount(), 1);
  assert.equal(
    await Promise.race([first, second, Promise.resolve('pending')]),
    'pending',
  );
  slow.resolve(models('fable'));
  assert.deepEqual(await Promise.all([first, second]), [['fable'], ['fable']]);
});

test('Claude logs the full model warm-up failure without rejecting startup', async (t) => {
  const logError = t.mock.fn<(event: string, error: unknown) => void>();
  const error = new Error('SDK diagnostic', {
    cause: new Error('CLI exited'),
  });
  const query = modelQuery(async () => {
    throw error;
  });
  const agent = new ClaudeAgent({ query }, 'claude', null, { logError });

  await agent.start();
  await setImmediate();
  assert.deepEqual(
    logError.mock.calls.map(({ arguments: args }) => args),
    [['claude.models_list_failed', error]],
  );
});

test('Claude stop closes the model warm-up query and waits for it', async (t) => {
  const slow = Promise.withResolvers<ModelInfo[]>();
  const close = t.mock.fn();
  const query = modelQuery(() => slow.promise, close);
  const agent = new ClaudeAgent({ query }, 'claude', null);
  await agent.start();
  await setImmediate();

  const stopped = agent.stop();
  assert.equal(close.mock.callCount(), 1);
  await setImmediate();
  assert.equal(
    await Promise.race([stopped, Promise.resolve('pending')]),
    'pending',
  );
  slow.resolve(models('fable'));
  await stopped;
});

for (const cached of [false, true]) {
  test(`Claude model discovery errors ${cached ? 'return the cache' : 'reject without a cache'}`, async (t) => {
    const logError = t.mock.fn<(event: string, error: unknown) => void>();
    const close = t.mock.fn();
    const error = new Error('Sensitive SDK diagnostic');
    let fail = !cached;
    const agent = new ClaudeAgent(
      {
        query: modelQuery(async () => {
          if (fail) throw error;
          return models('fable');
        }, close),
      },
      'claude',
      null,
      { logError },
    );

    if (cached) assert.deepEqual(await agent.listModels(), ['fable']);
    fail = true;
    if (cached) assert.deepEqual(await agent.listModels(), ['fable']);
    else await assert.rejects(agent.listModels(), error);
    assert.equal(close.mock.callCount(), cached ? 2 : 1);
    assert.deepEqual(
      logError.mock.calls.map(({ arguments: args }) => args),
      [['claude.models_list_failed', error]],
    );

    fail = false;
    assert.deepEqual(await agent.listModels(), ['fable']);
  });
}
