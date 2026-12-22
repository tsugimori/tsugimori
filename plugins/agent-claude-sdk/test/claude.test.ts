import type {
  SDKMessage,
  SDKRateLimitInfo,
} from '@anthropic-ai/claude-agent-sdk';
import type {
  AgentCompactionEvent,
  AgentIO,
  AgentRequest,
} from '@tsugimori/plugin-sdk';
import type { AgentWebContractFixture } from '@tsugimori/plugin-sdk/contract-test';

import { AgentFailure, toolResultWithImages } from '@tsugimori/plugin-sdk';
import {
  agentWebFetchFixture,
  agentWebSearchSample,
  checkAgentContract,
} from '@tsugimori/plugin-sdk/contract-test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { ClaudeAgent } from '../src/index.ts';
import { toolPermission } from '../src/permissions.ts';

type ClaudeQuery = NonNullable<
  ConstructorParameters<typeof ClaudeAgent>[0]['query']
>;

function turnAgent(
  {
    query,
  }: {
    query: (
      ...args: Parameters<ClaudeQuery>
    ) => AsyncGenerator<SDKMessage, void>;
  },
  id: string,
  apiKey?: string | null,
  options?: ConstructorParameters<typeof ClaudeAgent>[3],
) {
  return new ClaudeAgent(
    {
      query: (input) =>
        Object.assign(query(input), {
          close() {},
          async supportedModels() {
            return [];
          },
        }),
    },
    id,
    apiKey,
    options,
  );
}

async function collect<T>(iterable: AsyncIterable<T>) {
  const events: T[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

function request(
  workdir: string,
  signal = new AbortController().signal,
): AgentRequest {
  return {
    context: [
      { source: 'rule', trust: 'trusted', content: 'trusted rule' },
      { source: 'rule', trust: 'member', content: 'member rule' },
      { source: 'summary', trust: 'member', content: 'stored context' },
      { source: 'message', trust: 'owner', content: 'reply pong' },
    ],
    model: 'fake-model',
    thinking: 'low',
    signal,
    workdir,
    tools: [],
  };
}

const noSupplements = async function* () {};
const io: AgentIO = {
  requestApproval: () => Promise.resolve(false),
  supplements: noSupplements(),
};

function frame(value: Record<string, unknown>) {
  return { session_id: 'claude-native', ...value } as SDKMessage;
}

const success = frame({
  type: 'result',
  subtype: 'success',
  result: 'pong',
  usage: { input_tokens: 9, output_tokens: 1 },
});

function assistant(text: string, parent_tool_use_id: string | null = null) {
  return frame({
    type: 'assistant',
    parent_tool_use_id,
    message: { content: [{ type: 'text', text }], stop_reason: 'end_turn' },
  });
}

const toolResult = frame({
  type: 'user',
  parent_tool_use_id: null,
  message: { content: [{ type: 'tool_result', tool_use_id: 'read' }] },
});

const refusalDetails = {
  category: 'reasoning_extraction',
  explanation: 'Claude declined to share private reasoning.',
  model: 'refusal-model',
  requestId: 'req_refusal',
};

for (const [source, refusal] of [
  [
    'system message',
    frame({
      type: 'system',
      subtype: 'model_refusal_no_fallback',
      api_refusal_category: refusalDetails.category,
      api_refusal_explanation: refusalDetails.explanation,
      original_model: refusalDetails.model,
      request_id: refusalDetails.requestId,
    }),
  ],
  ...['stop reason', 'stop details'].map(
    (source) =>
      [
        source,
        frame({
          type: 'assistant',
          parent_tool_use_id: null,
          error: 'unknown',
          request_id: refusalDetails.requestId,
          message: {
            content: [{ type: 'text', text: 'Refused content' }],
            model: refusalDetails.model,
            stop_reason: source === 'stop reason' ? 'refusal' : null,
            stop_details: {
              ...(source === 'stop details' && { type: 'refusal' }),
              category: refusalDetails.category,
              explanation: refusalDetails.explanation,
            },
          },
        }),
      ] as const,
  ),
] as const) {
  test(`Claude fails after partial text on a refusal ${source}`, async () => {
    const agent = turnAgent(
      {
        async *query() {
          yield assistant('Partial text');
          yield refusal;
          yield success;
        },
      },
      'claude',
      null,
    );
    const events = agent.run(request(tmpdir()), io)[Symbol.asyncIterator]();
    assert.deepEqual((await events.next()).value, {
      type: 'sessionId',
      sessionId: 'claude-native',
    });
    assert.deepEqual((await events.next()).value, {
      type: 'text.delta',
      text: 'Partial text',
    });
    await assert.rejects(events.next(), (error: unknown) => {
      assert.ok(error instanceof AgentFailure);
      assert.equal(error.code, 'refusal');
      assert.deepEqual(error.details, refusalDetails);
      return true;
    });
    assert.equal((await events.next()).done, true);
  });
}

test('Claude reports the synthetic API error text and request ID', async () => {
  const agent = turnAgent(
    {
      async *query() {
        yield frame({
          type: 'assistant',
          parent_tool_use_id: null,
          error: 'invalid_request',
          isApiErrorMessage: true,
          request_id: 'req_invalid',
          message: {
            content: [
              { type: 'text', text: 'API Error: the request was invalid.' },
            ],
          },
        });
      },
    },
    'claude',
    null,
  );
  await assert.rejects(
    collect(agent.run(request(tmpdir()), io)),
    (error: unknown) => {
      assert.ok(error instanceof AgentFailure);
      assert.equal(error.code, 'invalid_request');
      assert.match(error.message, /API Error: the request was invalid\./);
      assert.equal(error.details.requestId, 'req_invalid');
      return true;
    },
  );
});

test(
  'Claude streams a structured reference batch while a tool is pending',
  { timeout: 5_000 },
  async () => {
    let delivered = false;
    let stopped = false;
    const offered = Promise.withResolvers<void>();
    const agent = turnAgent(
      {
        async *query({ prompt }) {
          assert.notEqual(typeof prompt, 'string');
          if (typeof prompt === 'string') return;
          const input = prompt[Symbol.asyncIterator]();
          assert.match(
            JSON.stringify((await input.next()).value),
            /reply pong/,
          );
          yield frame({ type: 'system', subtype: 'init', model: 'fake-model' });
          const waitingForTool = input.next();
          await offered.promise;
          yield frame({
            type: 'stream_event',
            parent_tool_use_id: null,
            event: {
              type: 'message_start',
              message: { model: 'fake-model', usage: {} },
            },
          });
          yield frame({
            type: 'assistant',
            parent_tool_use_id: null,
            message: {
              content: [{ type: 'text', text: 'Looking it up.' }],
              stop_reason: null,
            },
          });
          assert.equal(delivered, false);
          yield frame({
            type: 'assistant',
            parent_tool_use_id: null,
            message: {
              content: [{ type: 'tool_use', id: 'read', name: 'Read' }],
              stop_reason: null,
            },
          });
          yield assistant('Nested answer', 'read');
          const next = await waitingForTool;
          assert.equal(next.value?.client_composed, true);
          // 'now' interrupts the SDK and cancels the pending tool call.
          assert.equal(next.value?.priority, 'next');
          const content = next.value?.message.content;
          assert.equal(typeof content, 'string');
          assert.deepEqual(
            String(content)
              .split('\n')
              .map((line) => JSON.parse(line)),
            [
              { source: 'system', trust: 'trusted', content: 'Reference only' },
              { source: 'message', trust: 'member', content: 'Tokyo' },
            ],
          );
          const waiting = input.next();
          yield toolResult;
          yield assistant('pong');
          assert.equal((await waiting).done, true);
          yield success;
        },
      },
      'claude',
      null,
    );
    const events = await collect(
      agent.run(request(tmpdir()), {
        ...io,
        async *contextSupplements(signal) {
          offered.resolve();
          yield {
            blocks: [{ source: 'message', trust: 'member', content: 'Stale' }],
            delivered: () => assert.fail('stale batch was acknowledged'),
            refresh: () => ({
              blocks: [
                {
                  scope: 'inline',
                  source: 'system',
                  trust: 'trusted',
                  content: 'Reference only',
                },
                { source: 'message', trust: 'member', content: 'Tokyo' },
              ],
              delivered: () => {
                delivered = true;
              },
            }),
          };
          if (!signal.aborted)
            await new Promise<void>((resolve) =>
              signal.addEventListener('abort', () => resolve(), { once: true }),
            );
          stopped = true;
        },
      }),
    );
    assert.ok(delivered && stopped);
    assert.ok(events.some((event) => event.type === 'text.final'));
  },
);

for (const streamed of [false, true]) {
  test(
    `Claude closes supplement input at a ${streamed ? 'streamed' : 'complete'} final response`,
    { timeout: 5_000 },
    async () => {
      const reading = Promise.withResolvers<void>();
      const offer = Promise.withResolvers<void>();
      let closed = false;
      let delivered = false;
      const agent = turnAgent(
        {
          async *query({ prompt }) {
            assert.notEqual(typeof prompt, 'string');
            if (typeof prompt === 'string') return;
            const input = prompt[Symbol.asyncIterator]();
            await input.next();
            const next = input.next();
            await reading.promise;
            if (streamed) {
              yield frame({
                type: 'stream_event',
                parent_tool_use_id: null,
                event: {
                  type: 'message_start',
                  message: { model: 'fake-model', usage: {} },
                },
              });
              yield frame({
                type: 'assistant',
                parent_tool_use_id: null,
                message: {
                  content: [{ type: 'text', text: 'pong' }],
                  stop_reason: null,
                },
              });
              assert.equal(closed, false);
              yield frame({
                type: 'stream_event',
                parent_tool_use_id: null,
                event: {
                  type: 'message_delta',
                  delta: { stop_reason: 'end_turn' },
                  usage: { output_tokens: 1 },
                },
              });
            } else yield assistant('pong');
            assert.equal(closed, true);
            offer.resolve();
            assert.equal((await next).done, true);
            yield { ...success, result: '' } as SDKMessage;
          },
        },
        'claude',
        null,
      );
      const events = await collect(
        agent.run(request(tmpdir()), {
          ...io,
          contextFinished: () => {
            closed = true;
          },
          async *contextSupplements(signal) {
            reading.resolve();
            await offer.promise;
            assert.equal(signal.aborted, true);
            yield {
              blocks: [{ source: 'message', trust: 'member', content: 'Late' }],
              delivered: () => {
                delivered = true;
              },
            };
          },
        }),
      );
      assert.equal(delivered, false);
      assert.deepEqual(events.at(-1), { type: 'text.final', text: 'pong' });
    },
  );
}

test('Claude names each tool call when the model starts writing it', async () => {
  const toolStart = (id: string, name: string) =>
    frame({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id, name, input: {} },
      },
    });
  const agent = turnAgent(
    {
      async *query() {
        yield toolStart('call-1', 'mcp__tsugimori__job_start');
        yield toolStart('call-2', 'Bash');
        // A subagent's tool calls are not the turn's own.
        yield frame({
          ...toolStart('call-3', 'Read'),
          parent_tool_use_id: 'call-9',
        });
        yield success;
      },
    },
    'claude',
    null,
  );
  const events = await collect(
    agent.run(
      {
        ...request(tmpdir()),
        tools: [
          {
            name: 'job.start',
            description: 'Start a job',
            schema: { type: 'object' },
            run: () => Promise.resolve({}),
          },
        ],
      },
      io,
    ),
  );
  assert.deepEqual(
    events.filter(({ type }) => type === 'tool.generating'),
    [
      { type: 'tool.generating', callId: 'call-1', name: 'job.start' },
      { type: 'tool.generating', callId: 'call-2', name: 'Bash' },
    ],
  );
});

test('Claude recovers an answer after a silent response within the same tool round', async () => {
  for (const last of ['NO_REPLY: already answered', '']) {
    for (const interveningTool of [false, true]) {
      const agent = turnAgent(
        {
          async *query() {
            yield assistant('pong');
            if (interveningTool) yield toolResult;
            yield assistant('Nested output', 'read');
            yield assistant(last);
            yield { ...success, result: last } as SDKMessage;
          },
        },
        'claude',
        null,
      );
      const events = await collect(agent.run(request(tmpdir()), io));
      const text = interveningTool ? last : 'pong';
      assert.deepEqual(
        events.filter(({ type }) => type === 'text.final'),
        text ? [{ type: 'text.final', text }] : [],
      );
    }
  }
});

test('Claude removes silent output segments and retains the first reason', async () => {
  for (const [messages, result, expected] of [
    [['NO_REPLY: first', 'real reply'], 'real reply', 'real reply'],
    [
      ['NO_REPLY: first', 'NO_REPLY: second'],
      'NO_REPLY: second',
      'NO_REPLY: first',
    ],
    [['real reply'], 'NO_REPLY: first\n\nNO_REPLY: second', 'real reply'],
  ] as const) {
    const agent = turnAgent(
      {
        async *query() {
          for (const text of messages) yield assistant(text);
          yield { ...success, result } as SDKMessage;
        },
      },
      'claude',
      null,
    );
    const events = await collect(agent.run(request(tmpdir()), io));
    assert.deepEqual(events.at(-1), { type: 'text.final', text: expected });
  }
});

test('Claude caches only plan quota windows and replaces each reported window', async () => {
  let quota: SDKRateLimitInfo;
  const agent = turnAgent(
    {
      async *query() {
        yield frame({ type: 'rate_limit_event', rate_limit_info: quota });
        yield success;
      },
    },
    'claude',
    null,
  );
  const update = async (info: SDKRateLimitInfo) => {
    quota = info;
    await collect(agent.run(request(tmpdir()), io));
    return agent.describeQuota();
  };
  assert.equal(agent.describeQuota(), undefined);
  assert.equal(
    await update({ rateLimitType: 'seven_day_opus', status: 'rejected' }),
    undefined,
  );
  const primary = {
    usedPercent: 25,
    resetsAt: 1_800_000_000,
    windowDurationMins: 300,
  };
  const secondary = {
    usedPercent: 24,
    resetsAt: 1_800_100_000,
    windowDurationMins: 10_080,
  };
  assert.deepEqual(
    await update({
      rateLimitType: 'five_hour',
      status: 'allowed',
      utilization: 0.25,
      resetsAt: primary.resetsAt,
    }),
    { primary },
  );
  assert.deepEqual(
    await update({
      rateLimitType: 'seven_day',
      status: 'allowed_warning',
      utilization: 24,
      resetsAt: secondary.resetsAt,
    }),
    { primary, secondary },
  );
  assert.deepEqual(
    await update({
      rateLimitType: 'five_hour',
      status: 'rejected',
      resetsAt: primary.resetsAt,
    }),
    {
      primary: { resetsAt: primary.resetsAt, windowDurationMins: 300 },
      secondary,
      rateLimitReachedType: 'five_hour',
    },
  );
  const nextSecondary = { resetsAt: 1_800_200_000, windowDurationMins: 10_080 };
  assert.deepEqual(
    await update({
      rateLimitType: 'seven_day',
      status: 'allowed',
      resetsAt: nextSecondary.resetsAt,
    }),
    {
      primary: { resetsAt: primary.resetsAt, windowDurationMins: 300 },
      secondary: nextSecondary,
      rateLimitReachedType: 'five_hour',
    },
  );
  assert.deepEqual(
    await update({
      rateLimitType: 'five_hour',
      status: 'allowed',
      utilization: 0,
    }),
    {
      primary: { usedPercent: 0, windowDurationMins: 300 },
      secondary: nextSecondary,
    },
  );
});

test('Claude replaces a stale weekly quota with the next turn snapshot', async () => {
  // Shapes copied from Claude CLI 0.3.329 stream output around an early reset.
  let quota: SDKRateLimitInfo;
  const agent = turnAgent(
    {
      async *query() {
        yield frame({ type: 'rate_limit_event', rate_limit_info: quota });
        yield success;
      },
    },
    'claude',
    null,
  );
  const update = async (info: SDKRateLimitInfo) => {
    quota = info;
    await collect(agent.run(request(tmpdir()), io));
    return agent.describeQuota();
  };
  const resetsAt = 1_897_310_800;
  const weekly = (utilization: number, status: string) =>
    ({ unifiedWindows: { seven_day: { utilization, resetsAt, status } } }) as {
      unifiedWindows: unknown;
    };
  assert.deepEqual(
    await update({
      status: 'allowed_warning',
      resetsAt,
      rateLimitType: 'seven_day',
      utilization: 0.99,
      ...weekly(0.99, 'allowed_warning'),
    }),
    { secondary: { usedPercent: 99, resetsAt, windowDurationMins: 10_080 } },
  );
  assert.deepEqual(
    await update({
      status: 'rejected',
      resetsAt,
      rateLimitType: 'seven_day',
      ...weekly(1, 'rejected'),
    }),
    {
      secondary: { usedPercent: 100, resetsAt, windowDurationMins: 10_080 },
      rateLimitReachedType: 'seven_day',
    },
  );
  assert.deepEqual(
    await update({
      status: 'allowed',
      resetsAt,
      rateLimitType: 'seven_day',
      ...weekly(0, 'allowed'),
    }),
    { secondary: { usedPercent: 0, resetsAt, windowDurationMins: 10_080 } },
  );
  assert.deepEqual(
    await update({ status: 'allowed', resetsAt, rateLimitType: 'seven_day' }),
    { secondary: { resetsAt, windowDurationMins: 10_080 } },
  );
});

test('Claude stops reporting a reached limit once its window has reset', async (t) => {
  const quota: SDKRateLimitInfo = {
    status: 'rejected',
    rateLimitType: 'seven_day',
    resetsAt: 1_000,
  };
  const agent = turnAgent(
    {
      async *query() {
        yield frame({ type: 'rate_limit_event', rate_limit_info: quota });
        yield success;
      },
    },
    'claude',
    null,
  );
  await collect(agent.run(request(tmpdir()), io));
  t.mock.method(Date, 'now', () => 999_000);
  assert.equal(agent.describeQuota()?.rateLimitReachedType, 'seven_day');
  t.mock.method(Date, 'now', () => 1_000_000);
  assert.equal(agent.describeQuota()?.rateLimitReachedType, undefined);
});

test('Claude reports configured defaults and tracks SDK init metadata per session', async () => {
  let sessionId = 'first';
  const invalidReview = 'NO_REPLY\n\n{"verdict":"approve","reason":"Safe."}';
  const deps = {
    async *query({ options }: Parameters<ClaudeQuery>[0]) {
      if (sessionId === 'review') {
        assert.equal(options?.model, 'haiku');
        assert.equal(options?.maxTurns, 1);
        assert.equal(options?.persistSession, false);
        assert.equal(options?.resume, undefined);
        assert.deepEqual(options?.tools, []);
      }
      yield frame({
        type: 'system',
        subtype: 'init',
        session_id: sessionId,
        model: 'claude-sonnet-4-6',
        effort: 'medium',
      });
      yield {
        ...success,
        session_id: sessionId,
        ...(sessionId === 'review' && { result: invalidReview }),
      };
    },
  };
  const input = { ...request(tmpdir()), model: 'default', thinking: undefined };
  const agent = turnAgent(deps, 'claude', null);
  assert.deepEqual(agent.describeDefaults(), {});
  assert.equal(agent.describeSession('first'), undefined);
  await collect(agent.run(input, io));
  const observed = { model: 'claude-sonnet-4-6', effort: 'medium' };
  assert.deepEqual(agent.describeDefaults(), observed);
  assert.deepEqual(agent.describeSession('first'), observed);
  assert.equal(agent.describeSession('other'), undefined);

  sessionId = 'summary';
  await collect(
    agent.run({ ...input, model: 'claude-haiku-4-5', purpose: 'summary' }, io),
  );
  assert.deepEqual(agent.describeDefaults(), observed);
  assert.equal(agent.describeSession('summary'), undefined);

  sessionId = 'review';
  const review = await collect(
    agent.run(
      {
        ...input,
        ephemeral: true,
        model: agent.reviewerModel(),
        purpose: 'approval-review',
      },
      io,
    ),
  );
  assert.deepEqual(
    review.filter(({ type }) => type === 'text.final'),
    [{ type: 'text.final', text: invalidReview }],
  );
  assert.equal(agent.describeSession('review'), undefined);

  sessionId = 'summary';
  const configured = { model: 'claude-opus-4-8', effort: 'high' };
  const pinned = turnAgent(deps, 'claude', null, configured);
  assert.deepEqual(pinned.describeDefaults(), configured);
  await collect(
    pinned.run(
      { ...input, model: configured.model, thinking: configured.effort },
      io,
    ),
  );
  assert.deepEqual(pinned.describeDefaults(), configured);
  assert.deepEqual(pinned.describeSession('summary'), observed);
});

test('Claude applies model, effort and fast mode to a resumed query', async () => {
  const optionsSeen: unknown[] = [];
  const agent = turnAgent(
    {
      async *query({ options }) {
        const settings = options?.settings;
        optionsSeen.push({
          model: options?.model,
          effort: options?.effort,
          fastMode:
            typeof settings === 'object' ? settings.fastMode : undefined,
          resume: options?.resume,
        });
        yield frame({ type: 'system', subtype: 'init' });
        yield success;
      },
    },
    'claude',
    null,
  );
  const initial = { ...request(tmpdir()), serviceTier: 'fast' };
  await collect(agent.run(initial, io));
  await collect(
    agent.run({ ...initial, model: 'default', serviceTier: undefined }, io),
  );
  const resumed = { ...initial, resumeSessionId: 'claude-native' };
  await collect(
    agent.run(
      { ...resumed, model: 'other', thinking: 'max', serviceTier: 'default' },
      io,
    ),
  );
  await collect(
    agent.run(
      {
        ...resumed,
        model: 'default',
        thinking: undefined,
        serviceTier: 'codex-only-tier',
      },
      io,
    ),
  );
  assert.deepEqual(optionsSeen, [
    { model: 'fake-model', effort: 'low', fastMode: true, resume: undefined },
    // `default` reaches the CLI as its alias, so a new session and a resumed
    // one both follow the CLI's current default model.
    {
      model: 'default',
      effort: 'low',
      fastMode: undefined,
      resume: undefined,
    },
    { model: 'other', effort: 'max', fastMode: false, resume: 'claude-native' },
    {
      model: 'default',
      effort: undefined,
      fastMode: undefined,
      resume: 'claude-native',
    },
  ]);
});

test('Claude gives a resumed session the data blocks of its turn, and leaves out the history it has', async () => {
  const prompts: { prompt: string; resume?: string }[] = [];
  const agent = turnAgent(
    {
      async *query({ options, prompt }) {
        prompts.push({ resume: options?.resume, prompt: String(prompt) });
        yield frame({ type: 'system', subtype: 'init' });
        yield success;
      },
    },
    'claude',
    null,
  );
  const review = {
    scope: 'turn',
    source: 'external',
    trust: 'untrusted',
    content:
      'Decision review data [{"ticket":7,"findings":[{"id":"R12.1","type":"extra","problem":"Adds a cache."}]}]',
  } as const;
  const instruction = {
    scope: 'turn',
    source: 'system',
    trust: 'trusted',
    content: 'The following decision review data block lists what it found.',
  } as const;
  const base = request(tmpdir());
  const input = {
    ...base,
    context: [
      ...base.context.slice(0, -1),
      instruction,
      review,
      base.context.at(-1)!,
    ],
  };
  await collect(agent.run(input, io));
  await collect(agent.run({ ...input, resumeSessionId: 'claude-native' }, io));
  const line = (block: { content: string; source: string; trust: string }) =>
    JSON.stringify({
      source: block.source,
      trust: block.trust,
      content: block.content,
    });
  const turnEnd = [
    line(review),
    line({ source: 'message', trust: 'owner', content: 'reply pong' }),
    '<trusted_turn_instructions>',
    line(instruction),
    '</trusted_turn_instructions>',
  ];
  assert.deepEqual(prompts, [
    {
      resume: undefined,
      prompt: [
        line({ source: 'rule', trust: 'member', content: 'member rule' }),
        line({ source: 'summary', trust: 'member', content: 'stored context' }),
        ...turnEnd,
      ].join('\n'),
    },
    { resume: 'claude-native', prompt: turnEnd.join('\n') },
  ]);
});

test('Claude reports a checkpoint after each turn and resumes a copy at one', async () => {
  const entry = (text: string, uuid: string, parent: string | null = null) =>
    frame({
      type: 'assistant',
      parent_tool_use_id: parent,
      uuid,
      message: { content: [{ type: 'text', text }], stop_reason: 'end_turn' },
    });
  const optionsSeen: unknown[] = [];
  const agent = turnAgent(
    {
      async *query({ options }) {
        optionsSeen.push({
          resume: options?.resume,
          resumeSessionAt: options?.resumeSessionAt,
          forkSession: options?.forkSession,
        });
        yield frame({ type: 'system', subtype: 'init' });
        yield entry('Working', 'entry-1');
        yield entry('Sub-agent', 'sub-entry', 'tool');
        yield entry('Done', 'entry-2');
        yield success;
      },
    },
    'claude',
    null,
  );
  const events = await collect(agent.run(request(tmpdir()), io));
  // The checkpoint is the turn's last main-chain entry, reported last.
  assert.deepEqual(events.at(-1), {
    type: 'checkpoint',
    checkpoint: 'entry-2',
  });
  await collect(
    agent.run(
      {
        ...request(tmpdir()),
        resumeSessionId: 'claude-native',
        resumeAt: 'entry-1',
      },
      io,
    ),
  );
  const summary = await collect(
    agent.run({ ...request(tmpdir()), purpose: 'summary' }, io),
  );
  assert.equal(summary.filter(({ type }) => type === 'checkpoint').length, 0);
  assert.deepEqual(optionsSeen.slice(0, 2), [
    { resume: undefined, resumeSessionAt: undefined, forkSession: undefined },
    {
      resume: 'claude-native',
      resumeSessionAt: 'entry-1',
      forkSession: true,
    },
  ]);
});

test('Claude adds no co-author attribution to commits or pull requests', async () => {
  const attributions: unknown[] = [];
  const agent = turnAgent(
    {
      async *query({ options }) {
        const settings = options?.settings;
        attributions.push(
          typeof settings === 'object' ? settings.attribution : undefined,
        );
        yield frame({ type: 'system', subtype: 'init' });
        yield success;
      },
    },
    'claude',
    null,
  );
  await collect(agent.run(request(tmpdir()), io));
  assert.deepEqual(attributions, [{ commit: '', pr: '' }]);
});

test('Claude sends the workspace header only for a configured workspace ID', async () => {
  const runs = [
    { apiKey: 'fake-api-key', options: { workspaceId: 'wrkspc_fake01' } },
    { apiKey: 'fake-api-key', options: {} },
    // A subscription or setup-token login keeps its environment unchanged.
    { apiKey: null, options: { token: 'fake-oauth-token' } },
    { apiKey: null, options: {} },
  ];
  const seen: (Record<string, string | undefined> | undefined)[] = [];
  for (const { apiKey, options } of runs) {
    const agent = turnAgent(
      {
        async *query({ options: query }) {
          seen.push(query?.env);
          yield frame({ type: 'system', subtype: 'init' });
          yield success;
        },
      },
      'claude',
      apiKey,
      options,
    );
    await collect(agent.run(request(tmpdir()), io));
  }
  assert.equal(
    seen[0]?.ANTHROPIC_CUSTOM_HEADERS,
    'anthropic-workspace-id: wrkspc_fake01',
  );
  assert.equal(seen[0]?.ANTHROPIC_API_KEY, 'fake-api-key');
  for (const env of seen.slice(1))
    assert.ok(env && !('ANTHROPIC_CUSTOM_HEADERS' in env));
  assert.equal(seen[2]?.CLAUDE_CODE_OAUTH_TOKEN, 'fake-oauth-token');
  assert.equal(seen[2]?.ANTHROPIC_API_KEY, undefined);
  assert.equal(seen[3]?.CLAUDE_CODE_OAUTH_TOKEN, undefined);
});

test('Claude reports the CLI credential source of each turn, or unknown without one', async () => {
  for (const [source, expected] of [
    ['ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY'],
    ['none', 'none'],
    [undefined, 'unknown'],
  ] as const) {
    const agent = turnAgent(
      {
        async *query() {
          yield frame({
            type: 'system',
            subtype: 'init',
            model: 'claude-resolved',
            ...(source && { apiKeySource: source }),
          });
          yield success;
        },
      },
      'claude',
      null,
    );
    const events = await collect(agent.run(request(tmpdir()), io));
    const model = events.find((event) => event.type === 'model');
    assert.equal(
      model?.type === 'model' && model.apiKeySource,
      expected,
      String(source),
    );
  }
});

test('Claude keeps normal tools for ephemeral queries and discards their session metadata', async () => {
  const agent = turnAgent(
    {
      async *query({ options }) {
        assert.equal(options?.persistSession, false);
        assert.equal(options?.resume, undefined);
        assert.ok(
          Array.isArray(options?.tools) && options.tools.includes('Read'),
        );
        yield frame({ type: 'system', subtype: 'init', model: 'fake-model' });
        yield success;
      },
    },
    'claude',
    null,
  );
  const events = await collect(
    agent.run({ ...request(tmpdir()), ephemeral: true }, io),
  );
  assert.deepEqual(events.at(-1), { type: 'text.final', text: 'pong' });
  assert.equal(agent.describeSession('claude-native'), undefined);
});

test(
  'Claude isolates settings, routes tool permissions and streams typed SDK events',
  { timeout: 5_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'tsugimori-claude-test-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workdir = join(root, 'chat');
    await mkdir(workdir);
    await mkdir(join(workdir, '.config'));
    await writeFile(join(workdir, 'inside.txt'), 'example');
    await writeFile(join(root, 'outside.txt'), 'example');
    await symlink('../outside.txt', join(workdir, 'link.txt'));
    await symlink('.config', join(workdir, 'config-link'));
    await symlink('.config/new.txt', join(workdir, 'dangling-config-link'));
    const approvals: string[] = [];
    const agent = turnAgent(
      {
        async *query({ options, prompt }) {
          assert.ok(options?.canUseTool);
          assert.ok(options.abortController);
          assert.equal(options.cwd, workdir);
          assert.equal(options.model, 'fake-model');
          assert.equal(options.effort, 'low');
          assert.deepEqual(options.settingSources, []);
          assert.deepEqual(options.skills, []);
          assert.equal(options.permissionMode, 'default');
          assert.equal(options.sandbox?.allowUnsandboxedCommands, false);
          assert.ok(
            options.sandbox?.filesystem?.denyWrite?.includes(
              join(workdir, '.config'),
            ),
          );
          assert.equal(options.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '400000');
          assert.match(String(options.systemPrompt), /trusted rule/);
          assert.doesNotMatch(String(options.systemPrompt), /member rule/);
          if (options.resume) {
            assert.equal(options.resume, 'claude-native');
            assert.doesNotMatch(String(prompt), /member rule|stored context/);
          } else
            assert.match(String(prompt), /member rule[\s\S]*stored context/);

          const control = {
            signal: options.abortController.signal,
            toolUseID: 'tool-1',
            requestId: 'request-1',
          };
          const allowed = await options.canUseTool(
            'Read',
            { file_path: 'inside.txt' },
            control,
          );
          const denied = await options.canUseTool(
            'Read',
            { file_path: 'link.txt' },
            control,
          );
          const bash = await options.canUseTool(
            'Bash',
            { command: 'pwd' },
            control,
          );
          assert.equal(allowed?.behavior, 'allow');
          assert.equal(denied?.behavior, 'deny');
          assert.equal(bash?.behavior, 'allow');
          for (const [tool, input] of [
            ['Write', { file_path: '.config/new.txt' }],
            ['Write', { file_path: 'dangling-config-link' }],
            ['Edit', { file_path: 'config-link/new.txt' }],
            ['NotebookEdit', { notebook_path: 'config-link/new.ipynb' }],
          ] as const) {
            assert.equal(
              (await options.canUseTool(tool, input, control))?.behavior,
              'deny',
            );
          }

          yield frame({
            type: 'system',
            subtype: 'init',
            model: 'claude-resolved',
            effort: 'high',
          });
          yield frame({
            type: 'stream_event',
            parent_tool_use_id: null,
            event: {
              type: 'content_block_delta',
              index: 0,
              delta: {
                type: 'thinking_delta',
                thinking: 'Visible Claude thought',
              },
            },
          });
          yield await Promise.resolve(
            frame({
              type: 'assistant',
              parent_tool_use_id: null,
              message: {
                content: [
                  { type: 'thinking', thinking: 'Visible Claude thought' },
                  { type: 'redacted_thinking', data: 'Excluded thought' },
                  {
                    type: 'tool_use',
                    id: 'tool-1',
                    name: 'Bash',
                    input: { command: 'pwd' },
                  },
                ],
              },
            }),
          );
          yield frame({
            type: 'user',
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'tool-1',
                  is_error: false,
                  content: 'sample output',
                },
              ],
            },
          });
          yield frame({
            type: 'stream_event',
            parent_tool_use_id: null,
            event: {
              type: 'content_block_delta',
              delta: { type: 'text_delta', text: 'pong' },
            },
          });
          yield frame({
            type: 'result',
            subtype: 'success',
            result: 'pong',
            usage: { input_tokens: 9, output_tokens: 1 },
          });
        },
      },
      'claude',
    );
    const input = request(workdir);
    const host = {
      ...io,
      async requestApproval(
        approval: Parameters<AgentIO['requestApproval']>[0],
      ) {
        approvals.push(approval.action);
        assert.equal(approval.resource.type, 'project');
        return approval.action === 'claude.Bash';
      },
    };
    const first = await collect(agent.run(input, host));
    const second = await collect(
      agent.run({ ...input, resumeSessionId: 'claude-native' }, host),
    );
    assert.deepEqual(approvals, [
      'claude.Read',
      'claude.Bash',
      'claude.Read',
      'claude.Bash',
    ]);
    assert.deepEqual(first, [
      { type: 'sessionId', sessionId: 'claude-native' },
      {
        type: 'model',
        model: 'claude-resolved',
        reasoning: 'high',
        apiKeySource: 'unknown',
      },
      { type: 'reasoning', text: 'Visible Claude thought' },
      {
        type: 'tool.started',
        callId: 'tool-1',
        name: 'Bash',
        args: { command: 'pwd' },
      },
      {
        type: 'tool.finished',
        callId: 'tool-1',
        name: 'Bash',
        status: 'ok',
        result: 'sample output',
      },
      { type: 'text.delta', text: 'pong' },
      { type: 'usage', contextTokens: 10, inputTokens: 9, outputTokens: 1 },
      { type: 'text.final', text: 'pong' },
    ]);
    assert.deepEqual(second, first);
  },
);

test(
  'passes the Claude threshold and compacts the resumed session with the native slash command',
  { timeout: 5_000 },
  async () => {
    const agent = turnAgent(
      {
        async *query({ options, prompt }) {
          assert.equal(options?.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '275000');
          const manual = prompt === '/compact';
          if (manual) {
            assert.equal(options?.resume, 'claude-native');
            assert.deepEqual(options?.tools, []);
          } else {
            assert.match(String(prompt), /reply pong/);
          }
          yield await Promise.resolve(
            frame({
              type: 'system',
              subtype: 'init',
              slash_commands: ['compact'],
            }),
          );
          yield frame({
            type: 'system',
            subtype: 'compact_boundary',
            compact_metadata: {
              trigger: manual ? 'manual' : 'auto',
              pre_tokens: 125_000,
              post_tokens: 600,
              duration_ms: 15,
            },
          });
          yield frame({
            type: 'result',
            subtype: 'success',
            result: 'Complete',
            usage: { input_tokens: 9, output_tokens: 1 },
          });
        },
      },
      'claude',
      null,
      { compactAt: 125_000 },
    );
    const input = request(tmpdir());
    const events = await collect(agent.run(input, io));
    assert.deepEqual(
      events.filter(({ type }) => type === 'compaction'),
      [
        {
          type: 'compaction',
          trigger: 'native',
          status: 'ok',
          tokensBefore: 125_000,
          tokensAfter: 600,
          durationMs: 15,
        },
      ],
    );
    assert.deepEqual(
      await agent.compact({ ...input, sessionId: 'claude-native' }),
      {
        status: 'compacted',
        tokensBefore: 125_000,
        tokensAfter: 600,
        durationMs: 15,
      },
    );
  },
);

test('Claude manual compaction distinguishes unsupported commands from sessions without a compaction boundary', async () => {
  for (const supported of [false, true]) {
    const agent = turnAgent(
      {
        async *query() {
          yield await Promise.resolve(
            frame({
              type: 'system',
              subtype: 'init',
              slash_commands: supported ? ['compact'] : [],
            }),
          );
          yield frame({
            type: 'result',
            subtype: 'success',
            result: 'Not enough messages to compact.',
          });
        },
      },
      'claude',
      null,
    );
    assert.deepEqual(
      await agent.compact({ ...request(tmpdir()), sessionId: 'claude-native' }),
      {
        status: supported ? 'skipped' : 'unsupported',
      },
    );
  }
});

test(
  'Claude compacts in the background and queues resumed messages in order',
  { timeout: 5_000 },
  async (t) => {
    const compactStarted = Promise.withResolvers<void>();
    const finishCompact = Promise.withResolvers<void>();
    const finishSecond = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    const traced = Promise.withResolvers<AgentCompactionEvent>();
    const order: string[] = [];
    const agent = turnAgent(
      {
        async *query({ options, prompt }) {
          const requiredWindow = options?.resume ? '300000' : '400000';
          assert.equal(
            options?.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW,
            requiredWindow,
          );
          if (prompt === '/compact') {
            assert.equal(options?.resume, 'claude-native');
            order.push('compact started');
            compactStarted.resolve();
            await finishCompact.promise;
            order.push('compact finished');
            yield frame({
              type: 'system',
              subtype: 'compact_boundary',
              compact_metadata: {
                trigger: 'manual',
                pre_tokens: 260_010,
                post_tokens: 4_500,
                duration_ms: 15,
              },
            });
          } else {
            const { content } = JSON.parse(String(prompt).split('\n').at(-1)!);
            order.push(content);
            if (content === 'second') {
              secondStarted.resolve();
              await finishSecond.promise;
            }
            // Only the newest model call's context should count, including cache reads.
            const cached = content === 'first' ? 260_000 : 10_000;
            yield frame({
              type: 'stream_event',
              parent_tool_use_id: null,
              event: {
                type: 'message_start',
                message: {
                  model: 'fake-model',
                  usage: {
                    input_tokens: 8,
                    cache_read_input_tokens: cached,
                    output_tokens: 0,
                  },
                },
              },
            });
            yield frame({
              type: 'stream_event',
              parent_tool_use_id: null,
              event: {
                type: 'message_delta',
                delta: { stop_reason: 'end_turn' },
                usage: { output_tokens: 2 },
              },
            });
          }
          yield frame({
            type: 'result',
            subtype: 'success',
            result: 'reply',
            num_turns: 2,
            usage: {
              input_tokens: 600_000,
              cache_read_input_tokens: 280_000,
              cache_creation_input_tokens: 23,
              output_tokens: 10,
            },
            modelUsage: {
              'subagent-model': { contextWindow: 50_000 },
              'fake-model': { contextWindow: 300_000 },
            },
          });
        },
      },
      'claude',
      null,
    );
    t.after(async () => {
      finishCompact.resolve();
      finishSecond.resolve();
      await agent.stop();
    });
    const input = request(tmpdir());
    const turn = (content: string, resumeSessionId?: string) =>
      agent.run(
        {
          ...input,
          context: [{ source: 'message', trust: 'owner', content }],
          resumeSessionId,
        },
        {
          ...io,
          reportCompaction: traced.resolve,
        },
      );

    const first = await collect(turn('first'));
    assert.deepEqual(
      first.find(({ type }) => type === 'usage'),
      {
        type: 'usage',
        contextTokens: 260_010,
        contextWindow: 300_000,
        inputTokens: 880_023,
        cachedInputTokens: 280_000,
        cacheWriteTokens: 23,
        outputTokens: 10,
      },
    );
    assert.ok(
      first.some(
        (event) => event.type === 'text.final' && event.text === 'reply',
      ),
    );
    await compactStarted.promise;
    const second = collect(turn('second', 'claude-native'));
    const third = collect(turn('third', 'claude-native'));
    const shared = agent.compact({ ...input, sessionId: 'claude-native' });
    await delay(0);
    assert.deepEqual(order, ['first', 'compact started']);
    finishCompact.resolve();
    await secondStarted.promise;
    assert.deepEqual(order, [
      'first',
      'compact started',
      'compact finished',
      'second',
    ]);
    finishSecond.resolve();
    await Promise.all([second, third]);
    assert.deepEqual(order, [
      'first',
      'compact started',
      'compact finished',
      'second',
      'third',
    ]);
    assert.deepEqual(await shared, {
      status: 'compacted',
      shared: true,
      tokensBefore: 260_010,
      tokensAfter: 4_500,
      durationMs: 15,
    });
    assert.deepEqual(await traced.promise, {
      type: 'compaction',
      trigger: 'post-turn',
      status: 'ok',
      tokensBefore: 260_010,
      tokensAfter: 4_500,
      durationMs: 15,
    });
  },
);

test(
  'Claude propagates cancellation to the SDK abort controller',
  { timeout: 5_000 },
  async () => {
    const started = Promise.withResolvers<void>();
    const agent = turnAgent(
      {
        async *query({ options }) {
          assert.ok(options?.abortController);
          started.resolve();
          yield await delay(5_000, frame({ type: 'system' }), {
            signal: options.abortController.signal,
          });
        },
      },
      'claude',
    );
    const controller = new AbortController();
    const running = collect(
      agent.run(request(tmpdir(), controller.signal), io),
    );
    await started.promise;
    controller.abort();
    await assert.rejects(running, { name: 'AbortError' });
  },
);

test('Claude sends native base64 image blocks with the new user message', async () => {
  const agent = turnAgent(
    {
      async *query({ prompt, options }) {
        assert.equal(options?.resume, 'claude-native');
        assert.ok(typeof prompt !== 'string');
        const messages = await collect(prompt);
        assert.deepEqual(
          messages.map(({ message }) => message),
          [
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    source: 'message',
                    trust: 'owner',
                    content: 'reply pong',
                  }),
                },
                {
                  type: 'text',
                  text: JSON.stringify({ messageId: 'photo', index: 0 }),
                },
                {
                  type: 'image',
                  source: {
                    type: 'base64',
                    media_type: 'image/png',
                    data: 'AQID',
                  },
                },
              ],
            },
          ],
        );
        yield success;
      },
    },
    'claude',
    null,
  );
  await collect(
    agent.run(
      {
        ...request(tmpdir()),
        resumeSessionId: 'claude-native',
        images: [
          {
            mime: 'image/png',
            data: 'AQID',
            source: { messageId: 'photo', index: 0 },
          },
        ],
      },
      io,
    ),
  );
});

test('Claude sends tool images as MCP content and omits them for text-only models', async (t) => {
  const workdir = await mkdtemp(
    join(tmpdir(), 'tsugimori-claude-tool-images-'),
  );
  t.after(() => rm(workdir, { recursive: true, force: true }));
  for (const model of ['claude-sonnet-4-6', 'claude-2.1']) {
    const vision = model !== 'claude-2.1';
    const agent = turnAgent(
      {
        async *query({ options }) {
          const config = options?.mcpServers?.tsugimori;
          assert.ok(config?.type === 'sdk' && 'instance' in config);
          const { instance } = config;
          type Transport = Parameters<typeof instance.connect>[0];
          type Message = Parameters<NonNullable<Transport['onmessage']>>[0];
          const response = Promise.withResolvers<Message>();
          const transport: Transport = {
            async start() {},
            async close() {},
            async send(message) {
              response.resolve(message);
            },
          };
          await instance.connect(transport);
          try {
            yield frame({ type: 'system', subtype: 'init', model });
            transport.onmessage?.({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name: 'web_download', arguments: {} },
            });
            const text = '{"path":"download.png"}';
            assert.deepEqual(await response.promise, {
              jsonrpc: '2.0',
              id: 1,
              result: {
                content: vision
                  ? [
                      { type: 'text', text },
                      { type: 'image', data: 'AQID', mimeType: 'image/png' },
                    ]
                  : [
                      {
                        type: 'text',
                        text:
                          text +
                          '\nTool result images could not be shown to this model.',
                      },
                    ],
              },
            });
            yield success;
          } finally {
            await instance.close();
          }
        },
      },
      'claude',
      null,
    );
    await collect(
      agent.run(
        {
          ...request(workdir),
          model: 'default',
          tools: [
            {
              name: 'web.download',
              webReader: true,
              description: 'Download a file',
              schema: { type: 'object' },
              async run() {
                return toolResultWithImages({ path: 'download.png' }, [
                  { data: 'AQID', mime: 'image/png' },
                ]);
              },
            },
          ],
        },
        io,
      ),
    );
  }
});

test('Claude permits gateway tools through canUseTool without setting allowedTools', async (t) => {
  const workdir = await mkdtemp(join(tmpdir(), 'tsugimori-claude-tools-'));
  t.after(() => rm(workdir, { recursive: true, force: true }));
  const agent = turnAgent(
    {
      async *query({ options }) {
        assert.ok(options?.canUseTool);
        assert.equal('allowedTools' in options, false);
        const toolName = 'mcp__tsugimori__web_fetch';
        const input = { url: 'https://example.com/' };
        const permissions = {
          requestId: 'request',
          signal: t.signal,
          toolUseID: 'gateway-tool',
        };
        assert.deepEqual(
          await options.canUseTool(toolName, input, permissions),
          { behavior: 'allow', updatedInput: input },
        );
        const hook = options.hooks?.PreToolUse?.[0]?.hooks[0];
        assert.ok(hook);
        assert.deepEqual(
          await hook(
            {
              hook_event_name: 'PreToolUse',
              session_id: 'claude-native',
              transcript_path: '',
              cwd: workdir,
              tool_name: toolName,
              tool_input: input,
              tool_use_id: permissions.toolUseID,
            },
            permissions.toolUseID,
            { signal: t.signal },
          ),
          {},
        );
        yield success;
      },
    },
    'claude',
    null,
  );
  await collect(
    agent.run(
      {
        ...request(workdir),
        tools: [agentWebFetchFixture],
        web: { search: false, fetch: true },
      },
      {
        ...io,
        async requestApproval() {
          assert.fail('Gateway tools should never request host approval');
        },
      },
    ),
  );
});

test('Claude shows declared skills with built-in tool results only', async (t) => {
  const workdir = await mkdtemp(join(tmpdir(), 'tsugimori-claude-skills-'));
  t.after(() => rm(workdir, { recursive: true, force: true }));
  const asked: string[] = [];
  const agent = turnAgent(
    {
      async *query({ options }) {
        const hook = options?.hooks?.PostToolUse?.[0]?.hooks[0];
        assert.ok(hook);
        const run = (tool_name: string) =>
          hook(
            {
              hook_event_name: 'PostToolUse',
              session_id: 'claude-native',
              transcript_path: '',
              cwd: workdir,
              tool_name,
              tool_input: {},
              tool_response: 'ok',
              tool_use_id: 'call',
            },
            'call',
            { signal: t.signal },
          );
        assert.deepEqual(await run('WebSearch'), {
          hookSpecificOutput: {
            hookEventName: 'PostToolUse',
            additionalContext: 'Skill text',
          },
        });
        assert.deepEqual(await run('Read'), {});
        assert.deepEqual(await run('mcp__tsugimori__web_fetch'), {});
        yield success;
      },
    },
    'claude',
    null,
  );
  await collect(
    agent.run(
      {
        ...request(workdir),
        tools: [agentWebFetchFixture],
        web: { search: true, fetch: true },
      },
      {
        ...io,
        async toolSkills(tool) {
          asked.push(tool);
          return tool === 'WebSearch' ? 'Skill text' : undefined;
        },
      },
    ),
  );
  assert.deepEqual(asked, ['WebSearch', 'Read']);
});

function* claudeWebSearchFrames() {
  const { callId, durationMs, query, url } = agentWebSearchSample;
  yield frame({
    type: 'assistant',
    parent_tool_use_id: null,
    message: {
      content: [
        { type: 'tool_use', id: callId, name: 'WebSearch', input: { query } },
      ],
    },
  });
  yield frame({
    type: 'user',
    message: {
      content: [
        { type: 'tool_result', tool_use_id: callId, content: 'Search summary' },
      ],
    },
    tool_use_result: {
      query,
      durationSeconds: durationMs / 1_000,
      results: [
        { tool_use_id: callId, content: [{ title: 'Example', url }] },
        'Search summary',
      ],
    },
  });
}

test('Claude native read-only metadata matches the previous tool list', async () => {
  const names = ['Glob', 'Grep', 'Read', 'WebFetch', 'WebSearch', 'Bash'];
  const agent = turnAgent(
    {
      async *query() {
        yield frame({
          type: 'assistant',
          parent_tool_use_id: null,
          message: {
            content: names.map((name) => ({
              type: 'tool_use',
              id: name,
              name,
              input: {},
            })),
          },
        });
        yield success;
      },
    },
    'claude',
    null,
  );
  const events = await collect(agent.run(request(tmpdir()), io));
  assert.deepEqual(
    events.flatMap((event) =>
      event.type === 'tool.started' && event.readOnly ? [event.name] : [],
    ),
    ['Glob', 'Grep', 'Read', 'WebFetch', 'web_search'],
  );
});

async function listGatewayTools(
  options: NonNullable<Parameters<ClaudeQuery>[0]['options']>,
) {
  const config = options.mcpServers?.tsugimori;
  if (!config) return [];
  assert.ok(config.type === 'sdk' && 'instance' in config);
  const { instance } = config;
  type Transport = Parameters<typeof instance.connect>[0];
  type Message = Parameters<NonNullable<Transport['onmessage']>>[0];
  const response = Promise.withResolvers<Message>();
  const transport: Transport = {
    async start() {},
    async close() {},
    async send(message) {
      response.resolve(message);
    },
  };
  await instance.connect(transport);
  try {
    transport.onmessage?.({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const message = await response.promise;
    assert.ok('result' in message && Array.isArray(message.result.tools));
    return message.result.tools.map((tool: { name: string }) => tool.name);
  } finally {
    await instance.close();
  }
}

test(
  'Claude SDK conforms to the agent contract',
  { timeout: 5000 },
  async () => {
    const workdir = tmpdir();
    let queries = 0;
    let offered: ReturnType<AgentWebContractFixture['readTools']> | undefined;
    const events = await checkAgentContract({
      create: () =>
        turnAgent(
          {
            async *query({ options }) {
              if (++queries === 2)
                throw new TypeError('fetch failed', {
                  cause: Object.assign(new Error('closed'), {
                    code: 'UND_ERR_SOCKET',
                  }),
                });
              offered = undefined;
              assert.ok(options);
              assert.equal(options.env?.CLAUDE_CODE_MAX_RETRIES, '0');
              assert.equal(options.env?.CLAUDE_CODE_DISABLE_REFUSAL_RETRY, '1');
              if (!options.sandbox) {
                assert.ok(Array.isArray(options.tools));
                const nativeSearch = options.tools.includes('WebSearch');
                const gateway = await listGatewayTools(options);
                const gatewayFetch = gateway.includes('web_fetch');
                const gatewayBrowse = gateway.includes('web_browse');
                offered = { nativeSearch, gatewayBrowse, gatewayFetch };
                assert.deepEqual(
                  gateway,
                  gatewayFetch ? ['web_fetch', 'web_browse'] : [],
                );
                assert.deepEqual(
                  options.tools.filter((name) => name.startsWith('Web')),
                  nativeSearch ? ['WebSearch'] : [],
                );
                const permissions = {
                  requestId: 'test-request',
                  signal: new AbortController().signal,
                  toolUseID: agentWebSearchSample.callId,
                };
                assert.equal(
                  (await options.canUseTool?.('WebFetch', {}, permissions))
                    ?.behavior,
                  'deny',
                );
                const { query } = agentWebSearchSample;
                assert.equal(
                  (
                    await options.canUseTool?.(
                      'WebSearch',
                      { query },
                      permissions,
                    )
                  )?.behavior,
                  nativeSearch ? 'allow' : 'deny',
                );
                if (nativeSearch) yield* claudeWebSearchFrames();
              }
              yield frame({
                type: 'system',
                subtype: 'init',
                model: 'fake-model',
              });
              yield success;
            },
          },
          'claude',
          null,
        ),
      io: {
        ...io,
        async requestApproval() {
          assert.fail('Scoped web tools should never request host approval');
        },
      },
      request: request(workdir),
      failure: {
        request: request(workdir),
        code: 'network',
        expected: /fetch failed/u,
      },
      web: {
        nativeSearch: true,
        request: {
          ...request(workdir),
          sandbox: {
            workdir,
            writable: [workdir],
            denyRead: [],
          },
        },
        readTools() {
          assert.ok(offered, 'Expected scoped Claude tool options');
          return offered;
        },
      },
    });
    assert.ok(events.some((event) => event.type === 'sessionId'));
    assert.ok(events.some((event) => event.type === 'usage'));
  },
);

test('Claude denies every built-in rule and skill write before asking for host approval', async (t) => {
  const workdir = await mkdtemp(join(tmpdir(), 'tsugimori-claude-rules-'));
  t.after(() => rm(workdir, { recursive: true, force: true }));
  await mkdir(join(workdir, 'skills'));
  await symlink('skills', join(workdir, 'alias'));
  const agent = turnAgent(
    {
      async *query({ options }) {
        assert.equal(options?.sandbox?.allowUnsandboxedCommands, false);
        assert.ok(
          options.sandbox.filesystem?.denyWrite?.includes(
            join(workdir, 'rules'),
          ),
        );
        assert.ok(
          options.sandbox.filesystem?.denyWrite?.includes(
            join(workdir, 'skills'),
          ),
        );
        for (const [name, input] of [
          ['Write', { file_path: 'rules/rule.md', content: 'Habit' }],
          ['Edit', { file_path: join(workdir, 'skills/skill/SKILL.md') }],
          ['MultiEdit', { file_path: 'rules/rule.md' }],
          ['NotebookEdit', { notebook_path: 'alias/new/file.ipynb' }],
        ] as const)
          assert.deepEqual(
            await options.canUseTool?.(name, input, {
              signal: t.signal,
              requestId: 'request',
              toolUseID: name,
            }),
            {
              behavior: 'deny',
              message: 'Use rules.write to change chat rules or skills.',
            },
          );
        yield success;
      },
    },
    'claude',
    null,
  );
  const denials: string[] = [];
  await collect(
    agent.run(request(workdir), {
      ...io,
      reportToolDenial: (id) => {
        denials.push(id);
      },
      requestApproval: () => {
        throw new Error('Unexpected owner approval');
      },
    }),
  );
  assert.deepEqual(denials, ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
});

test('Claude built-in write approval descriptions format paths without changing the approval scope', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'tsugimori-claude-write-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const workspace = await realpath(temp);
  const workdir = join(workspace, 'chat');
  await mkdir(workdir);
  const file = join(workdir, 'note.txt');
  await writeFile(file, 'Existing content');
  const link = join(workspace, 'note-link.txt');
  await symlink(file, link);
  const displayPaths = new Map([
    [workdir, '.'],
    [file, 'note.txt'],
    [link, 'note-link.txt'],
  ]);
  for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
    const key = tool === 'NotebookEdit' ? 'notebook_path' : 'file_path';
    const input = { content: 'New content', [key]: link };
    const permission = toolPermission(
      workdir,
      {
        ...io,
        async requestApproval({ action, description, resource }) {
          assert.equal(action, `claude.${tool}`);
          assert.ok(typeof description === 'function');
          const cardText = description((path) => {
            const displayed = displayPaths.get(path);
            assert.ok(displayed, path);
            return displayed;
          });
          assert.deepEqual(JSON.parse(cardText), {
            blockedPath: 'note-link.txt',
            input: { ...input, [key]: 'note-link.txt' },
            resolved: 'note.txt',
            target: 'note-link.txt',
            workdir: '.',
          });
          const scope = JSON.stringify({
            blockedPath: link,
            input,
            resolved: file,
            target: link,
            workdir,
          });
          assert.deepEqual(resource, {
            type: 'project',
            id: createHash('sha256').update(scope).digest('hex'),
          });
          return true;
        },
      },
      t.signal,
    );
    assert.deepEqual(
      await permission(tool, input, {
        blockedPath: link,
        requestId: 'request',
        signal: t.signal,
        toolUseID: tool,
      }),
      { behavior: 'allow', updatedInput: input },
    );
  }
});

test('Claude search approval descriptions format absolute glob patterns', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'tsugimori-claude-search-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const workdir = await realpath(temp);
  let requests = 0;
  const permission = toolPermission(
    workdir,
    {
      ...io,
      async requestApproval({ description }) {
        requests++;
        assert.ok(typeof description === 'function');
        const cardText = description(
          (path) => path.slice(workdir.length + 1) || '.',
        );
        assert.equal(cardText.includes(workdir), false);
        assert.match(cardText, /"(?:pattern|glob)":"\*\.md"/);
        return false;
      },
    },
    t.signal,
  );
  for (const [tool, key] of [
    ['Glob', 'pattern'],
    ['Grep', 'glob'],
  ] as const) {
    const result = await permission(
      tool,
      { [key]: join(workdir, '*.md') },
      {
        requestId: 'request',
        signal: t.signal,
        toolUseID: tool,
      },
    );
    assert.equal(result?.behavior, 'deny');
  }
  assert.equal(requests, 2);
});

test('Claude reports a Read of a chat file before the read runs', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'tsugimori-claude-read-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const workdir = await realpath(temp);
  await mkdir(join(workdir, 'rules'));
  await writeFile(join(workdir, 'rules', 'style.md'), 'v1');
  const reads: string[] = [];
  const permission = toolPermission(
    workdir,
    { ...io, reportFileRead: async (path) => void reads.push(path) },
    t.signal,
  );
  const options = { requestId: 'request', signal: t.signal, toolUseID: 'r' };
  const input = { file_path: 'rules/style.md' };
  assert.deepEqual(await permission('Read', input, options), {
    behavior: 'allow',
    updatedInput: input,
  });
  // Searches show matching lines only and are not counted as reads.
  await permission('Grep', { pattern: 'v1', path: 'rules' }, options);
  assert.deepEqual(reads, [join(workdir, 'rules', 'style.md')]);
});

test('Claude asks for host approval for unscoped native web tools', async () => {
  const approvals: string[] = [];
  const agent = turnAgent(
    {
      async *query({ options }) {
        assert.ok(Array.isArray(options?.tools));
        assert.deepEqual(await listGatewayTools(options), ['web_fetch']);
        assert.deepEqual(
          options.tools.filter((name) => name.startsWith('Web')),
          ['WebFetch', 'WebSearch'],
        );
        for (const tool of ['WebFetch', 'WebSearch']) {
          assert.equal(
            (
              await options.canUseTool?.(
                tool,
                {},
                {
                  requestId: 'test-request',
                  signal: new AbortController().signal,
                  toolUseID: 'test-tool',
                },
              )
            )?.behavior,
            'deny',
          );
        }
        yield success;
      },
    },
    'claude',
    null,
  );
  await collect(
    agent.run(
      {
        ...request(tmpdir()),
        tools: [agentWebFetchFixture],
        web: { search: true, fetch: true },
      },
      {
        ...io,
        async requestApproval({ action }) {
          approvals.push(action);
          return false;
        },
      },
    ),
  );
  assert.deepEqual(approvals, ['claude.WebFetch', 'claude.WebSearch']);
});

test('Claude receives a message with its source and trust first and the compact message fields', async () => {
  const prompts: string[] = [];
  const agent = turnAgent(
    {
      async *query({ prompt }) {
        prompts.push(String(prompt));
        yield frame({ type: 'system', subtype: 'init' });
        yield success;
      },
    },
    'claude',
    null,
  );
  await collect(
    agent.run(
      {
        ...request(tmpdir()),
        context: [
          {
            source: 'message',
            trust: 'member',
            content: 'Tokyo?',
            message: {
              id: '7',
              at: 1796811330999,
              from: ['member', 'Ada'],
              replyTo: { id: '6', from: ['owner', 'Owner'], text: 'hi' },
            },
          },
        ],
      },
      io,
    ),
  );
  assert.deepEqual(prompts, [
    '{"source":"message","trust":"member","id":"7","at":1796811330999,"from":["member","Ada"],"replyTo":{"id":"6","from":["owner","Owner"],"text":"hi"},"content":"Tokyo?"}',
  ]);
});

test('Claude runs deferred gateway tools through tool.load and tool.call without host approval or CLI tool search', async (t) => {
  const workdir = await mkdtemp(join(tmpdir(), 'tsugimori-claude-deferred-'));
  t.after(() => rm(workdir, { recursive: true, force: true }));
  const toolStart = (id: string, name: string) =>
    frame({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id, name, input: {} },
      },
    });
  const agent = turnAgent(
    {
      async *query({ options }) {
        assert.ok(options?.canUseTool);
        // The CLI's own tool search would also defer WebSearch.
        assert.equal(options.env?.ENABLE_TOOL_SEARCH, 'false');
        assert.ok(Array.isArray(options.tools));
        assert.ok(options.tools.includes('WebSearch'));
        assert.ok(!options.tools.includes('ToolSearch'));
        const hook = options.hooks?.PreToolUse?.[0]?.hooks[0];
        assert.ok(hook);
        for (const toolName of [
          'mcp__tsugimori__tool_load',
          'mcp__tsugimori__tool_call',
        ]) {
          const input = { names: ['schedule.create'] };
          const permissions = {
            requestId: 'request',
            signal: t.signal,
            toolUseID: toolName,
          };
          assert.deepEqual(
            await options.canUseTool(toolName, input, permissions),
            { behavior: 'allow', updatedInput: input },
          );
          assert.deepEqual(
            await hook(
              {
                hook_event_name: 'PreToolUse',
                session_id: 'claude-native',
                transcript_path: '',
                cwd: workdir,
                tool_name: toolName,
                tool_input: input,
                tool_use_id: toolName,
              },
              toolName,
              { signal: t.signal },
            ),
            {},
          );
        }
        yield toolStart('load-1', 'mcp__tsugimori__tool_load');
        yield toolStart('call-1', 'mcp__tsugimori__tool_call');
        yield success;
      },
    },
    'claude',
    null,
  );
  const events = await collect(
    agent.run(
      {
        ...request(workdir),
        tools: [
          {
            name: 'schedule.create',
            description: 'Create a reminder',
            schema: { type: 'object' },
            deferred: { summary: 'Set a reminder.' },
            run: () => Promise.resolve({}),
          },
        ],
        web: { search: true, fetch: false },
      },
      {
        ...io,
        async requestApproval() {
          assert.fail('Loader tools should never request host approval');
        },
      },
    ),
  );
  assert.deepEqual(
    events.filter(({ type }) => type === 'tool.generating'),
    [
      { type: 'tool.generating', callId: 'load-1', name: 'tool.load' },
      { type: 'tool.generating', callId: 'call-1', name: 'tool.call' },
    ],
  );
  // tool.load is recorded like a read-only agent tool. The tool a tool.call
  // runs records itself in the gateway, so tool.call adds no record.
  assert.deepEqual(
    events.flatMap((event) =>
      event.type === 'tool.started'
        ? [{ name: event.name, readOnly: event.readOnly }]
        : [],
    ),
    [{ name: 'tool.load', readOnly: true }],
  );
});

test('Claude runs the downloaded CLI and records its version and fallback', async () => {
  const seen: unknown[] = [];
  let state: import('@tsugimori/plugin-sdk').ClaudeCliState = {
    bundled: false,
    path: '/cache/2.1.400/claude',
    setting: 'latest',
    version: '2.1.400',
  };
  const agent = turnAgent(
    {
      async *query({ options }) {
        seen.push({
          path: options?.pathToClaudeCodeExecutable,
          resume: options?.resume,
        });
        yield frame({
          type: 'system',
          subtype: 'init',
          model: 'fake-model',
          claude_code_version: state.version,
        });
        yield success;
      },
    },
    'claude',
    null,
    { cli: { current: () => state, subscribe: () => () => {} } },
  );
  const first = await collect(agent.run(request(tmpdir()), io));
  assert.deepEqual(
    first.find((event) => event.type === 'model'),
    {
      type: 'model',
      model: 'fake-model',
      reasoning: undefined,
      apiKeySource: 'unknown',
      cli: { version: '2.1.400', setting: 'latest' },
    },
  );
  state = {
    bundled: true,
    setting: '2.1.999',
    version: '2.1.354',
    fallback: 'Could not download Claude CLI 2.1.999: offline',
  };
  // A resumed session keeps its session ID and follows the new CLI.
  const second = await collect(
    agent.run({ ...request(tmpdir()), resumeSessionId: 'claude-native' }, io),
  );
  assert.deepEqual(seen, [
    { path: '/cache/2.1.400/claude', resume: undefined },
    { path: undefined, resume: 'claude-native' },
  ]);
  assert.deepEqual(
    second.find((event) => event.type === 'model'),
    {
      type: 'model',
      model: 'fake-model',
      reasoning: undefined,
      apiKeySource: 'unknown',
      cli: {
        version: '2.1.354',
        setting: '2.1.999',
        fallback: 'Could not download Claude CLI 2.1.999: offline',
      },
    },
  );
  assert.deepEqual(agent.cli(), {
    version: '2.1.354',
    setting: '2.1.999',
    bundled: true,
    fallback: 'Could not download Claude CLI 2.1.999: offline',
  });
});

test('Claude without a CLI service runs the SDK bundled CLI as before', async () => {
  const seen: unknown[] = [];
  const agent = turnAgent(
    {
      async *query({ options }) {
        seen.push(
          options && 'pathToClaudeCodeExecutable' in options
            ? options.pathToClaudeCodeExecutable
            : 'absent',
        );
        yield frame({ type: 'system', subtype: 'init', model: 'fake-model' });
        yield success;
      },
    },
    'claude',
    null,
  );
  const events = await collect(agent.run(request(tmpdir()), io));
  assert.deepEqual(seen, ['absent']);
  const model = events.find((event) => event.type === 'model');
  assert.ok(model && !('cli' in model));
  assert.equal(agent.cli(), undefined);
});
