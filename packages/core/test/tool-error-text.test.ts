import type { Tracer } from '@tsugimori/trace';

import { setupCode, ToolFailure } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { HookRunner } from '../src/hooks.ts';
import type { ToolDetails } from '../src/tool-details.ts';

import { connectWebSocket } from '../../egress/test/fixtures/public-web.ts';
import { protectTools } from '../src/agent-run.ts';
import { itemResults, runItem } from '../src/batch-items.ts';
import { describeErrorForModel } from '../src/errors.ts';
import { webFetchTool } from '../src/web-fetch.ts';

const signal = new AbortController().signal;
const task = {
  chat: { adapterId: 'fake', chatId: 'one' },
  principal: { adapterId: 'fake', userId: 'user' },
  taskId: 'task-one',
  signal,
};

function lookupFailure(host: string) {
  return Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), {
    code: 'ENOTFOUND',
    errno: -3008,
    syscall: 'getaddrinfo',
    hostname: host,
  });
}

test('a failed web.fetch returns its cause message and code to the model without the stack', async () => {
  const host = 'nonexistent-host.invalid';
  const recorded: unknown[] = [];
  const toolDetails = {
    begin: () => ({
      finish: (_status: string, result: unknown) => recorded.push(result),
      resume() {},
      seq: 1,
    }),
    associate: (invocation: object) => invocation,
    redactor: () => (text: string) => text.replaceAll('s3cret', '[redacted]'),
    traceError: () => ({}),
    traceResult: () => undefined,
  } as unknown as ToolDetails;
  const [tool] = protectTools(
    {
      hooks: { emit: async () => {} } as unknown as HookRunner,
      trace: { begin: () => () => {} } as unknown as Tracer,
      task,
      toolDetails,
      requestApproval: async () => true,
    },
    [
      webFetchTool({
        connect: connectWebSocket,
        resolve: async (name) => {
          throw lookupFailure(name);
        },
        request: async () => {
          throw new Error('unreachable');
        },
      }),
    ],
  );
  const error: unknown = await tool!
    .run({ url: `https://${host}/?key=s3cret` }, undefined, 'call-1')
    .then(
      () => assert.fail('web.fetch should fail'),
      (error: unknown) => error,
    );
  // Both agents return a ToolFailure's message to the model as the tool result.
  assert.ok(error instanceof ToolFailure);
  assert.equal(
    error.message,
    `Web page download failed — caused by: getaddrinfo ENOTFOUND ${host} (ENOTFOUND)`,
  );
  assert.doesNotMatch(error.message, /\n|\bat .+:\d+:\d+/);
  // The tool record keeps the original error with its stack.
  const [original] = recorded;
  assert.ok(original instanceof ToolFailure);
  assert.equal(original.message, 'Web page download failed');
  assert.match(String((original.cause as Error).stack), /\n\s+at /);
});

test('an unexpected tool error reaches the model with its message and causes, redacted', async () => {
  const [tool] = protectTools(
    {
      hooks: { emit: async () => {} } as unknown as HookRunner,
      trace: { begin: () => () => {} } as unknown as Tracer,
      task,
      toolDetails: {
        begin: () => ({ finish() {}, resume() {}, seq: 1 }),
        associate: (invocation: object) => invocation,
        redactor: () => (text: string) =>
          text.replaceAll('s3cret', '[redacted]'),
        traceError: () => ({}),
        traceResult: () => undefined,
      } as unknown as ToolDetails,
      requestApproval: async () => true,
    },
    [
      {
        name: 'demo.fail',
        description: 'Fails',
        schema: { type: 'object', properties: {} },
        run: async () => {
          throw new TypeError('Cannot read s3cret of undefined', {
            cause: Object.assign(new Error('socket hang up'), {
              code: 'ECONNRESET',
            }),
          });
        },
      },
    ],
  );
  const error: unknown = await tool!.run({}, undefined, 'call-2').then(
    () => assert.fail('demo.fail should fail'),
    (error: unknown) => error,
  );
  assert.ok(error instanceof ToolFailure);
  assert.equal(
    error.message,
    'Cannot read [redacted] of undefined — caused by: socket hang up (ECONNRESET)',
  );
});

test('the model text lists every cause and aggregated error, redacted', () => {
  const failure = new ToolFailure('Upload failed', {
    cause: new Error('Request to https://api.example/?token=abc failed', {
      cause: new AggregateError(
        [
          Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443'), {
            code: 'ECONNREFUSED',
          }),
          'plain reason',
        ],
        'All attempts failed',
      ),
    }),
  });
  assert.equal(
    describeErrorForModel(failure, (text) => text.replace('abc', '[x]')),
    'Upload failed — caused by: Request to https://api.example/?token=[x] failed — caused by: All attempts failed [0: connect ECONNREFUSED 10.0.0.1:443 (ECONNREFUSED); 1: plain reason]',
  );
  assert.equal(describeErrorForModel(new ToolFailure('No cause')), 'No cause');
  const loop = new Error('loop');
  loop.cause = loop;
  assert.equal(
    describeErrorForModel(new ToolFailure('Outer', { cause: loop })),
    'Outer — caused by: loop — caused by: [circular]',
  );
});

test('every per-item error in a batch carries its cause chain, redacted', async () => {
  const results = [
    await runItem(signal, 'Item failed', async () => ({ ok: true })),
    await runItem(signal, 'Item failed', async () => {
      throw new ToolFailure('Attachment download failed', {
        cause: lookupFailure('files.invalid'),
      });
    }),
    await runItem(signal, 'Item failed', async () => {
      throw new Error('Podman could not start s3cret', {
        cause: Object.assign(new Error('connect ENOENT /run/podman.sock'), {
          code: 'ENOENT',
        }),
      });
    }),
  ];
  assert.deepEqual(
    itemResults(
      results,
      (index) => `Item ${index}`,
      () => {},
      (text) => text.replaceAll('s3cret', '[redacted]'),
    ),
    [
      { ok: true },
      {
        error:
          'Attachment download failed — caused by: getaddrinfo ENOTFOUND files.invalid (ENOTFOUND)',
      },
      {
        error:
          'Item failed — caused by: Podman could not start [redacted] — caused by: connect ENOENT /run/podman.sock (ENOENT)',
      },
    ],
  );
});

test('model error text carries catalog values without setupCode() marks', async () => {
  // Gateway catalogs mark IDs for chat inline code; the model reads plain text.
  const marked = new ToolFailure(`No runner ${setupCode('r-1')}.`);
  assert.equal(describeErrorForModel(marked), 'No runner r-1.');
  assert.equal(
    describeErrorForModel(
      new ToolFailure(`Start failed for ${setupCode('job-1')}`, {
        cause: new Error(`Runner ${setupCode('r-1')} is offline`),
      }),
    ),
    'Start failed for job-1 — caused by: Runner r-1 is offline',
  );
  // Per-item batch errors use the same text.
  assert.deepEqual(
    itemResults(
      [
        await runItem(signal, 'Item failed', async () => {
          throw marked;
        }),
        { ok: true },
      ],
      (index) => `Item ${index}`,
      () => {},
      (text) => text,
    ),
    [{ error: 'No runner r-1.' }, { ok: true }],
  );
  // Every tool error passes protectTools on its way to the model.
  const [tool] = protectTools(
    {
      hooks: { emit: async () => {} } as unknown as HookRunner,
      trace: { begin: () => () => {} } as unknown as Tracer,
      task,
      requestApproval: async () => true,
    },
    [
      {
        name: 'demo.marked',
        description: 'Fails with a catalog message',
        schema: { type: 'object', properties: {} },
        run: async () => {
          throw marked;
        },
      },
    ],
  );
  const error: unknown = await tool!.run({}).then(
    () => assert.fail('demo.marked should fail'),
    (error: unknown) => error,
  );
  assert.ok(error instanceof ToolFailure);
  assert.equal(error.message, 'No runner r-1.');
});

test('invalid tool arguments tell the model what to fix and keep the deferred summary on the agent tool', async () => {
  let ran = false;
  const [tool] = protectTools(
    {
      hooks: { emit: async () => {} } as unknown as HookRunner,
      trace: { begin: () => () => {} } as unknown as Tracer,
      task,
      requestApproval: async () => true,
    },
    [
      {
        name: 'schedule.create',
        description: 'Create a reminder',
        deferred: { summary: 'Set a reminder (e.g. "wake me up").' },
        schema: {
          type: 'object',
          properties: { at: { type: 'integer' } },
          required: ['at'],
          additionalProperties: false,
        },
        async run() {
          ran = true;
          return {};
        },
      },
    ],
  );
  assert.deepEqual(tool!.deferred, {
    summary: 'Set a reminder (e.g. "wake me up").',
  });
  // An agent can pass arguments its API did not check against the schema,
  // such as through Claude's tool.call.
  const error: unknown = await tool!
    .run({ at: 'tomorrow' }, undefined, 'call-1')
    .then(
      () => assert.fail('invalid arguments should fail'),
      (error: unknown) => error,
    );
  assert.ok(error instanceof ToolFailure);
  assert.equal(
    error.message,
    'Invalid tool arguments: arguments/at must be integer',
  );
  assert.equal(ran, false);
});
