import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import { ToolFailure } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { gatewayTools } from '../src/tools.ts';

test('Claude SDK MCP bridge lists every framework tool for the whole session and dispatches trusted tool wrappers', async (t) => {
  const schema = {
    type: 'object',
    properties: { id: { type: 'string' } },
    required: ['id'],
  };
  const { mcpServers, names } = gatewayTools(
    createSdkMcpServer,
    [
      {
        name: 'preview.close',
        description: 'Close a preview',
        schema,
        async run(args) {
          assert.deepEqual(args, { id: 'preview-1' });
          return { closed: 'preview-1' };
        },
      },
      {
        name: 'web.handoff',
        description: 'Request a browser handoff',
        schema,
        async run() {
          throw new ToolFailure(
            'Open a persistent browser tab with web.browse first',
          );
        },
      },
    ],
    () => true,
  );
  assert.deepEqual(names, [
    'mcp__tsugimori__preview_close',
    'mcp__tsugimori__web_handoff',
  ]);
  const { instance } = mcpServers.tsugimori;
  type Transport = Parameters<typeof instance.connect>[0];
  type Message = Parameters<NonNullable<Transport['onmessage']>>[0];
  let result = Promise.withResolvers<Message>();
  const notifications: Message[] = [];
  const transport: Transport = {
    async start() {},
    async close() {},
    async send(message) {
      if ('id' in message) result.resolve(message);
      else notifications.push(message);
    },
  };
  await instance.connect(transport);
  t.after(() => instance.close());
  const listed = {
    tools: [
      {
        name: 'preview_close',
        description: 'Close a preview',
        inputSchema: schema,
      },
      {
        name: 'web_handoff',
        description: 'Request a browser handoff',
        inputSchema: schema,
      },
    ],
  };
  // A tool whose prerequisites are not met yet is still listed, so the model
  // can see it from the first turn and the prompt prefix never changes.
  transport.onmessage?.({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(await result.promise, {
    jsonrpc: '2.0',
    id: 1,
    result: listed,
  });
  result = Promise.withResolvers<Message>();
  transport.onmessage?.({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'web_handoff', arguments: { id: 'tab' } },
  });
  assert.deepEqual(await result.promise, {
    jsonrpc: '2.0',
    id: 4,
    result: {
      isError: true,
      content: [
        {
          type: 'text',
          text: 'Open a persistent browser tab with web.browse first',
        },
      ],
    },
  });
  result = Promise.withResolvers<Message>();
  transport.onmessage?.({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'preview_close', arguments: { id: 'preview-1' } },
  });
  assert.deepEqual(await result.promise, {
    jsonrpc: '2.0',
    id: 2,
    result: {
      content: [{ type: 'text', text: '{"closed":"preview-1"}' }],
    },
  });
  result = Promise.withResolvers<Message>();
  transport.onmessage?.({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.deepEqual(await result.promise, {
    jsonrpc: '2.0',
    id: 3,
    result: listed,
  });
  assert.deepEqual(notifications, []);
});

test('Claude SDK sends sandbox network requests through the gateway exec.request tool and its approval card', async (t) => {
  const calls: unknown[] = [];
  const { mcpServers, names } = gatewayTools(
    createSdkMcpServer,
    [
      {
        name: 'exec.request',
        description: 'Run a command with network access',
        schema: { type: 'object' },
        async run(args) {
          calls.push(args);
          return { exitCode: 0 };
        },
      },
    ],
    () => true,
  );
  assert.deepEqual(names, ['mcp__tsugimori__exec_request']);
  const { instance } = mcpServers.tsugimori;
  type Transport = Parameters<typeof instance.connect>[0];
  type Message = Parameters<NonNullable<Transport['onmessage']>>[0];
  const result = Promise.withResolvers<Message>();
  const transport: Transport = {
    async start() {},
    async close() {},
    async send(message) {
      if ('id' in message) result.resolve(message);
    },
  };
  await instance.connect(transport);
  t.after(() => instance.close());
  const args = {
    cmd: ['curl', 'https://second.example'],
    reason: 'Read the page',
    domains: ['second.example'],
  };
  transport.onmessage?.({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'exec_request', arguments: args },
  });
  assert.deepEqual(await result.promise, {
    jsonrpc: '2.0',
    id: 1,
    result: { content: [{ type: 'text', text: '{"exitCode":0}' }] },
  });
  // The gateway tool decides on the card, so Claude shares the same flow.
  assert.deepEqual(calls, [args]);
});

test('Claude SDK allows the longest declared framework tool timeout plus a margin', () => {
  const tool = {
    description: 'Fixture tool',
    schema: { type: 'object' },
    async run() {},
  };
  const config = gatewayTools(
    createSdkMcpServer,
    [
      { ...tool, name: 'web.handoff' },
      { ...tool, name: 'wait.short', timeoutMs: 300_000 },
      { ...tool, name: 'wait.long', timeoutMs: 1_200_000 },
    ],
    () => true,
  );
  assert.equal(config.mcpServers.tsugimori.timeout, 1_205_000);
  assert.equal(
    gatewayTools(
      createSdkMcpServer,
      [{ ...tool, name: 'web.handoff' }],
      () => true,
    ).mcpServers.tsugimori.timeout,
    undefined,
  );
});

test('Claude SDK MCP bridge lists deferred tools by name and summary and runs them through tool.load and tool.call', async (t) => {
  const reminderSchema = {
    type: 'object',
    properties: { at: { type: 'integer' } },
    required: ['at'],
  };
  const runs: unknown[] = [];
  const { mcpServers, names } = gatewayTools(
    createSdkMcpServer,
    [
      {
        name: 'send.progress',
        description: 'Show progress',
        schema: { type: 'object' },
        async run() {
          return { shown: true };
        },
      },
      {
        name: 'schedule.create',
        description: 'Create a reminder',
        schema: reminderSchema,
        deferred: {
          summary: 'Set a reminder (e.g. "wake me tomorrow morning").',
        },
        async run(args, _context, callId) {
          runs.push({ args, callId });
          // The gateway wrapper checks arguments against the tool schema.
          if (typeof (args as { at?: unknown }).at !== 'number')
            throw new ToolFailure(
              "Invalid tool arguments: arguments must have required property 'at'",
            );
          return { id: 'r1' };
        },
      },
    ],
    () => true,
  );
  assert.deepEqual(names, [
    'mcp__tsugimori__send_progress',
    'mcp__tsugimori__tool_load',
    'mcp__tsugimori__tool_call',
  ]);
  const config = mcpServers.tsugimori;
  const { instance } = config;
  type Transport = Parameters<typeof instance.connect>[0];
  type Message = Parameters<NonNullable<Transport['onmessage']>>[0];
  let result = Promise.withResolvers<Message>();
  const transport: Transport = {
    async start() {},
    async close() {},
    async send(message) {
      if ('id' in message) result.resolve(message);
    },
  };
  await instance.connect(transport);
  t.after(() => instance.close());
  const request = async (
    id: number,
    method: string,
    params?: Record<string, unknown>,
  ) => {
    result = Promise.withResolvers<Message>();
    transport.onmessage?.({
      jsonrpc: '2.0',
      id,
      method,
      ...(params && { params }),
    });
    const message = await result.promise;
    assert.ok('result' in message);
    return message.result as Record<string, unknown>;
  };
  const text = (value: Record<string, unknown>) =>
    (value.content as { text: string }[])[0]!.text;

  const listed = await request(1, 'tools/list');
  const tools = listed.tools as { inputSchema: unknown; name: string }[];
  // The resident tool keeps its full definition; the deferred one is absent.
  assert.deepEqual(tools[0], {
    name: 'send_progress',
    description: 'Show progress',
    inputSchema: { type: 'object' },
  });
  assert.deepEqual(
    tools.map(({ name }) => name),
    ['send_progress', 'tool_load', 'tool_call'],
  );
  assert.deepEqual(
    (tools[1]!.inputSchema as { properties: { names: unknown } }).properties
      .names,
    {
      type: 'array',
      items: { type: 'string', enum: ['schedule.create'] },
      minItems: 1,
      uniqueItems: true,
    },
  );
  // The name and summary of a deferred tool are in every turn's instructions.
  const initialized = await request(8, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '0' },
  });
  const instructions = String(initialized.instructions);
  assert.match(
    instructions,
    /^- schedule\.create: Set a reminder \(e\.g\. "wake me tomorrow morning"\)\.$/m,
  );
  assert.match(instructions, /mcp__tsugimori__tool_load/);

  const loaded = await request(2, 'tools/call', {
    name: 'tool_load',
    arguments: { names: ['schedule.create'] },
  });
  assert.equal(loaded.isError, undefined);
  assert.deepEqual(JSON.parse(text(loaded)).tools, [
    {
      name: 'schedule.create',
      description: 'Create a reminder',
      inputSchema: reminderSchema,
    },
  ]);
  const unknown = await request(3, 'tools/call', {
    name: 'tool_load',
    arguments: { names: ['schedule.delete'] },
  });
  assert.equal(unknown.isError, true);
  assert.match(text(unknown), /Use one of: schedule\.create/);

  const called = await request(4, 'tools/call', {
    name: 'tool_call',
    arguments: { name: 'schedule.create', arguments: { at: 1 } },
  });
  assert.deepEqual(called, {
    content: [{ type: 'text', text: '{"id":"r1"}' }],
  });
  const invalid = await request(5, 'tools/call', {
    name: 'tool_call',
    arguments: { name: 'schedule.create', arguments: {} },
  });
  assert.deepEqual(invalid, {
    isError: true,
    content: [
      {
        type: 'text',
        text: "Invalid tool arguments: arguments must have required property 'at'",
      },
    ],
  });
  assert.deepEqual(runs, [
    { args: { at: 1 }, callId: '4' },
    { args: {}, callId: '5' },
  ]);
  // A deferred tool runs only through tool.call.
  const direct = await request(6, 'tools/call', {
    name: 'schedule_create',
    arguments: { at: 1 },
  });
  assert.equal(direct.isError, true);
  assert.equal(runs.length, 2);

  // Loading a tool does not change the list sent every turn.
  assert.deepEqual(await request(7, 'tools/list'), listed);
});

test('Claude SDK MCP bridge adds no loader tools or instructions when nothing is deferred', async (t) => {
  const { mcpServers, names } = gatewayTools(
    createSdkMcpServer,
    [
      {
        name: 'web.fetch',
        description: 'Fetch a page',
        schema: { type: 'object' },
        async run() {},
      },
    ],
    () => true,
  );
  assert.deepEqual(names, ['mcp__tsugimori__web_fetch']);
  const { instance } = mcpServers.tsugimori;
  type Transport = Parameters<typeof instance.connect>[0];
  type Message = Parameters<NonNullable<Transport['onmessage']>>[0];
  const response = Promise.withResolvers<Message>();
  const transport: Transport = {
    async start() {},
    async close() {},
    async send(message) {
      if ('id' in message) response.resolve(message);
    },
  };
  await instance.connect(transport);
  t.after(() => instance.close());
  transport.onmessage?.({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '0' },
    },
  });
  const message = await response.promise;
  assert.ok('result' in message);
  assert.equal(message.result.instructions, undefined);
});

test('Claude SDK MCP bridge rejects a gateway tool named like a loader tool', () => {
  const tool = {
    description: 'Fixture tool',
    schema: { type: 'object' },
    async run() {},
  };
  assert.throws(
    () =>
      gatewayTools(
        createSdkMcpServer,
        [
          { ...tool, name: 'tool.load' },
          {
            ...tool,
            name: 'schedule.create',
            deferred: { summary: 'Set a reminder.' },
          },
        ],
        () => true,
      ),
    /Conflicting Claude tool names/,
  );
});
