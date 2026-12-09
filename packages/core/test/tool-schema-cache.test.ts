import type { ToolDefinition } from '@tsugimori/plugin-sdk';
import type { Tracer } from '@tsugimori/trace';

import { Ajv } from 'ajv';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { HookRunner } from '../src/hooks.ts';
import type { ToolDetails } from '../src/tool-details.ts';

import { protectTools } from '../src/agent-run.ts';

const signal = new AbortController().signal;
const task = {
  chat: { adapterId: 'fake', chatId: 'one' },
  principal: { adapterId: 'fake', userId: 'user' },
  taskId: 'task-one',
  signal,
};

/** A fresh definition each call, as each turn builds its tools anew. */
function noteTool(
  property: string,
  calls: unknown[] = [],
): ToolDefinition<Record<string, string>> {
  return {
    name: 'test.note',
    description: 'Keep a note.',
    permission: {
      action: 'test.note',
      describe: (args) => `Keep ${JSON.stringify(args)}`,
      resource: () => ({ type: 'project', id: 'one' }),
    },
    schema: {
      type: 'object',
      properties: { [property]: { type: 'string' } },
      required: [property],
      additionalProperties: false,
    },
    async run(args) {
      calls.push(args);
      return { kept: args };
    },
  };
}

function protect(
  tools: readonly ToolDefinition<never>[],
  approvals: unknown[] = [],
  records: unknown[] = [],
) {
  const toolDetails = {
    begin: () => ({
      finish: (status: string, result: unknown) =>
        records.push({
          status,
          result: result instanceof Error ? result.message : result,
        }),
      resume() {},
      seq: 1,
    }),
    associate: (invocation: object) => invocation,
    redactor: () => (text: string) => text,
    traceError: () => ({}),
    traceResult: () => undefined,
  } as unknown as ToolDetails;
  return protectTools(
    {
      hooks: { emit: async () => {} } as unknown as HookRunner,
      trace: { begin: () => () => {} } as unknown as Tracer,
      task,
      toolDetails,
      requestApproval: async (request) => {
        approvals.push(request);
        return true;
      },
    },
    tools as readonly ToolDefinition[],
  );
}

async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return (error as Error).message;
  }
  assert.fail('The call did not fail');
}

test('the same tool schemas compile once across turns', (t) => {
  const compile = t.mock.method(Ajv.prototype, 'compile');
  protect([noteTool('first-turn-cache')]);
  protect([noteTool('first-turn-cache')]);
  assert.equal(compile.mock.callCount(), 1);
});

test('a changed tool schema compiles again and validates with the new schema', async (t) => {
  const compile = t.mock.method(Ajv.prototype, 'compile');
  const [before] = protect([noteTool('changed-before')]);
  assert.deepEqual(await before!.run({ 'changed-before': 'a' }), {
    kept: { 'changed-before': 'a' },
  });
  const [after] = protect([noteTool('changed-after')]);
  assert.equal(compile.mock.callCount(), 2);
  assert.deepEqual(await after!.run({ 'changed-after': 'b' }), {
    kept: { 'changed-after': 'b' },
  });
  assert.equal(
    await failure(after!.run({ 'changed-before': 'a' })),
    "Invalid tool arguments: arguments must have required property 'changed-after'",
  );
});

test('a cached schema rejects invalid arguments with the same message and record, without asking or running', async () => {
  const calls: unknown[] = [];
  const approvals: unknown[] = [];
  const rounds = [];
  for (let round = 0; round < 2; round++) {
    const records: unknown[] = [];
    const [tool] = protect(
      [noteTool('invalid-arguments', calls)],
      approvals,
      records,
    );
    rounds.push({ message: await failure(tool!.run({ other: 1 })), records });
  }
  assert.deepEqual(rounds[1], rounds[0]);
  assert.deepEqual(rounds[0], {
    message:
      "Invalid tool arguments: arguments must have required property 'invalid-arguments'",
    records: [
      {
        status: 'error',
        result:
          "Invalid tool arguments: arguments must have required property 'invalid-arguments'",
      },
    ],
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(approvals, []);
});

test('a cached schema asks for the same approval and records the same result', async () => {
  const rounds = [];
  for (let round = 0; round < 2; round++) {
    const calls: unknown[] = [];
    const approvals: unknown[] = [];
    const records: unknown[] = [];
    const [tool] = protect(
      [noteTool('approved-call', calls)],
      approvals,
      records,
    );
    const result = await tool!.run({ 'approved-call': 'x' });
    rounds.push({ approvals, calls, records, result });
  }
  assert.deepEqual(rounds[1], rounds[0]);
  assert.deepEqual(rounds[0], {
    approvals: [
      {
        action: 'test.note',
        description: 'Keep {"approved-call":"x"}',
        resource: { type: 'project', id: 'one' },
        pendingSummary: undefined,
        reuseGrant: undefined,
      },
    ],
    calls: [{ 'approved-call': 'x' }],
    records: [{ status: 'ok', result: { kept: { 'approved-call': 'x' } } }],
    result: { kept: { 'approved-call': 'x' } },
  });
});

test('an invalid tool schema fails on every turn', () => {
  const broken = () => ({
    ...noteTool('broken-schema'),
    schema: { type: 'no-such-type' },
  });
  for (let round = 0; round < 2; round++)
    assert.throws(() => protect([broken()]), /schema is invalid/);
});

test('duplicate tool names still fail with a cached schema', () => {
  protect([noteTool('duplicate-name')]);
  assert.throws(
    () => protect([noteTool('duplicate-name'), noteTool('duplicate-name')]),
    /Duplicate tool name/,
  );
});
