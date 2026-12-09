import type {
  AgentEvent,
  AgentIO,
  AgentRequest,
  CheckContext,
} from '@tsugimori/plugin-sdk';

import {
  nativeCompactionLimit,
  toolResultWithImages,
} from '@tsugimori/plugin-sdk';
import {
  agentWebBrowseFixture,
  agentWebFetchFixture,
  agentWebSearchSample,
  checkAgentContract,
} from '@tsugimori/plugin-sdk/contract-test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { codexTurnFailure } from '../src/failure.ts';
import { CodexAgent } from '../src/index.ts';
import { mergeQuota } from '../src/quota.ts';
import { codexChecks } from '../src/setup.ts';
import { commandReads, TurnOutput } from '../src/turn.ts';

test('Codex shell commands report the files Codex parsed as reads', () => {
  const frame = (item: Record<string, unknown>, method = 'item/started') => ({
    method,
    params: {
      turnId: 't',
      item: { id: 'c', type: 'commandExecution', ...item },
    },
  });
  const read = (path: string) => ({
    type: 'read',
    command: `cat ${path}`,
    name: path,
    path,
  });
  assert.deepEqual(
    commandReads(
      frame({
        cwd: '/chat/rules',
        commandActions: [
          read('style.md'),
          read('/chat/skills/a.md'),
          { type: 'search', command: 'rg x', query: 'x', path: '.' },
          { type: 'listFiles', command: 'ls', path: '.' },
          { type: 'unknown', command: 'python3 x.py' },
        ],
      }),
      '/chat',
    ),
    ['/chat/rules/style.md', '/chat/skills/a.md'],
  );
  // Without a cwd the command runs in the turn's workdir.
  assert.deepEqual(
    commandReads(frame({ commandActions: [read('rules/r.md')] }), '/chat'),
    ['/chat/rules/r.md'],
  );
  // Only the start of a command counts, so each read is reported once.
  assert.deepEqual(
    commandReads(
      frame({ commandActions: [read('r.md')] }, 'item/completed'),
      '/chat',
    ),
    [],
  );
});

test('describes model, effort and service tier configured at the root of the Codex home', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'tsugimori-codex-defaults-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agent = new CodexAgent({}, 'custom', { codexHome: home });
  const config = join(home, 'config.toml');
  assert.deepEqual(await agent.describeDefaults(), {});

  await writeFile(
    config,
    [
      'instructions = """',
      '[ignored]',
      'model = "also-ignored"',
      'service_tier = "also-ignored"',
      '"""',
      'model = "gpt-6.2-sol" # selected model',
      '"model_reasoning_effort" = \'high\' # selected effort',
      "service_tier = 'fast' # selected tier",
      '[profiles.other]',
      'model = "other-model"',
      'model_reasoning_effort = "low"',
      'service_tier = "flex"',
    ].join('\r\n'),
  );
  assert.deepEqual(await agent.describeDefaults(), {
    model: 'gpt-6.2-sol',
    effort: 'high',
    serviceTier: 'fast',
  });

  await writeFile(
    config,
    'model_reasoning_effort = "medium"\n[profiles.other]\nmodel = "ignored"\nservice_tier = "flex"',
  );
  assert.deepEqual(await agent.describeDefaults(), { effort: 'medium' });
});

const fakeServer = String.raw`
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const write = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const threads = new Map();
const approvals = new Map();
const steering = new Map();
let next = 0;
let initialized = false;
let quotaReads = 0;
let settingsTurn = 0;
const webSearch = process.env.TEST_CODEX_WEB_SEARCH && JSON.parse(process.env.TEST_CODEX_WEB_SEARCH);
const settings = process.env.TEST_CODEX_AGENT_SETTINGS && [
  { model: 'configured-model', effort: 'low', tier: 'fast' },
  { model: 'chat-model', effort: 'xhigh', tier: 'default' },
  { model: 'fake-model', effort: 'medium', tier: null },
];
const quotaUpdate = (rateLimits) =>
  write({ method: 'account/rateLimits/updated', params: { rateLimits } });
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  const answer = (result) => write({ id, result });
  if (method === 'initialize') {
    assert.equal(params.clientInfo.name, 'tsugimori');
    answer({});
  } else if (method === 'initialized') {
    initialized = true;
  } else if (method === 'account/rateLimits/read') {
    assert.ok(initialized);
    assert.equal(++quotaReads, 1);
    if (process.env.TEST_CODEX_QUOTA) {
      quotaUpdate({ primary: { usedPercent: 11 }, secondary: null, planType: null });
      answer({
        rateLimits: {
          primary: { usedPercent: 8, windowDurationMins: 300, resetsAt: 101 },
          secondary: { usedPercent: 23, windowDurationMins: 10080, resetsAt: 102 },
          limitName: 'Codex', planType: 'pro', rateLimitReachedType: null,
        },
        accountEmail: 'private@example.invalid',
      });
    } else {
      write({ id, error: { code: Number(process.env.TEST_CODEX_QUOTA_ERROR ?? -32601) } });
    }
  } else if (method === 'config/read') {
    answer({ config: settings ? { model: null, model_reasoning_effort: null, service_tier: null } : {} });
  } else if (method === 'model/list' && process.env.TEST_CODEX_CATALOG === 'current') {
    answer({ data: [
      { model: 'gpt-6-sol', isDefault: true, inputModalities: ['text', 'image'] },
      { model: 'gpt-6-luna', inputModalities: ['text', 'image'] },
      { model: 'gpt-5.6-luna', inputModalities: ['text', 'image'] },
      { model: 'codex-auto-review', hidden: true, inputModalities: ['text', 'image'] },
    ] });
  } else if (method === 'model/list') {
    answer(params.cursor === 'page-2'
      ? { data: [
          { id: 'alternate', supportedReasoningEfforts: [{ reasoningEffort: 'minimal' }] },
          { model: 'hidden-model', hidden: true, supportedReasoningEfforts: [], inputModalities: ['text'] },
          { model: 'uncataloged-efforts', hidden: true },
          { model: 'fake-hidden-nano', hidden: true, inputModalities: ['text'] },
          { model: 'fake-image-nano', inputModalities: ['image'] },
          { model: 'fake-review-mini', inputModalities: ['text'] },
        ] }
      : {
          data: [{
            id: 'fake-model-id', model: 'fake-model', isDefault: true, defaultReasoningEffort: 'medium',
            inputModalities: ['text', 'image'],
            supportedReasoningEfforts: ['max', 'high', 'low', 'xhigh', 'medium'].map(
              (reasoningEffort) => ({ reasoningEffort, description: '' }),
            ),
          }],
          nextCursor: 'page-2',
        });
  } else if (method === 'thread/start' || method === 'thread/resume') {
    assert.ok(initialized);
    assert.equal(params.cwd, '/tmp/work');
    assert.equal(params.config.features.sleep_tool, false);
    if (settings) {
      const expected = settings[settingsTurn];
      assert.equal(params.model, expected.model);
      assert.equal(params.config.model_reasoning_effort, expected.effort);
      assert.equal(params.serviceTier, expected.tier);
      assert.equal(method, settingsTurn === 0 ? 'thread/start' : 'thread/resume');
    }
    assert.equal(params.config.model_auto_compact_token_limit, Number(process.env.TEST_CODEX_NATIVE_LIMIT ?? 400000));
    if (process.env.TEST_CODEX_TIMING) {
      const expected = JSON.parse(process.env.TEST_CODEX_TIMING);
      assert.deepEqual(params.config.features, {
        ...expected.features,
        sleep_tool: false,
        ...(Array.isArray(params.environments) && { shell_tool: false, unified_exec: false }),
      });
      assert.equal(params.config.model_post_turn_compact_threshold_percent, expected.postTurn);
    }
    const scoped = Array.isArray(params.environments);
    if (scoped) {
      assert.equal(params.config.features.shell_tool, false);
      assert.equal(params.config.features.unified_exec, false);
      assert.deepEqual(params.runtimeWorkspaceRoots, ['/tmp/work']);
      assert.deepEqual(params.environments, []);
      assert.equal(params.sandbox, 'read-only');
      assert.equal(params.config.permissions, undefined);
      if (!webSearch && !params.threadId)
        assert.ok(['schedule_list', 'exec_request'].includes(params.dynamicTools[0].name));
    } else {
      assert.equal(params.config.features.shell_tool, undefined);
      assert.equal(params.sandbox, undefined);
      assert.equal(params.permissions, 'tsugimori-chat');
      assert.equal(params.config.default_permissions, params.permissions);
      assert.deepEqual(params.runtimeWorkspaceRoots, ['/tmp/work']);
      assert.deepEqual(params.config['permissions.tsugimori-chat'], {
        filesystem: {
          ':root': 'read',
          ...(process.env.TEST_CODEX_WORKSPACE && {
            '/tmp/gateway/memory': 'deny',
            '/tmp/gateway/chats': {
              '*/*/memory': 'deny',
              '*/*/.git/objects': 'deny',
            },
          }),
          ':workspace_roots': {
            '.': 'write',
            '.agents': 'read',
            '.aws': 'read',
            '.codex': 'read',
            '.config': 'read',
            '.git': 'read',
            '.git/objects': 'deny',
            memory: 'deny',
            rules: 'read',
            skills: 'read',
          },
        },
        network: { enabled: false },
      });
    }
    assert.equal(params.approvalPolicy, 'never');
    const threadId = params.threadId ?? 'thread-' + ++next;
    if (params.threadId) {
      assert.equal(params.excludeTurns, true);
      assert.equal([...threads.values()].some(({ ephemeral }) => ephemeral), false);
    }
    const web = webSearch && {
      method,
      search: params.config.web_search,
      tools: params.dynamicTools?.map(({ name }) => name),
    };
    threads.set(threadId, { scoped, resumed: method === 'thread/resume', ephemeral: params.ephemeral, web, dynamicTools: params.dynamicTools });
    answer({
      activePermissionProfile: params.permissions ? { id: params.permissions } : null,
      thread: { id: threadId },
      serviceTier: method === 'thread/start' ? 'fast' : params.threadId === 'thread-null' ? null : 'default',
    });
  } else if (method === 'thread/fork') {
    const parent = threads.get(params.threadId);
    assert.ok(parent?.scoped);
    assert.equal(params.config.features.sleep_tool, false);
    assert.equal(params.config.features.shell_tool, false);
    assert.equal(params.config.features.unified_exec, false);
    assert.equal(parent.ephemeral, undefined);
    assert.equal(params.excludeTurns, true);
    assert.equal(params.sandbox, 'read-only');
    assert.equal(params.environments, undefined);
    const threadId = 'fork-' + ++next;
    threads.set(threadId, { scoped: true, ephemeral: params.ephemeral, fork: true });
    answer({ thread: { id: threadId } });
  } else if (method === 'thread/unsubscribe') {
    assert.equal(threads.get(params.threadId)?.ephemeral, true);
    threads.delete(params.threadId);
    answer({ status: 'unsubscribed' });
  } else if (method === 'thread/compact/start') {
    const { threadId } = params;
    assert.ok(threads.get(threadId)?.resumed);
    if (process.env.TEST_CODEX_NO_COMPACT) {
      write({ id, error: { code: -32601, message: 'Method not found' } });
      continue;
    }
    const turnId = 'turn-' + ++next;
    const notify = (method, params) => write({ method, params: { threadId, turnId, ...params } });
    const item = { type: 'contextCompaction', id: 'compact-' + turnId };
    notify('turn/started', { turn: { id: turnId, status: 'inProgress' } });
    answer({});
    notify('item/started', { item, startedAtMs: 100 });
    notify('thread/tokenUsage/updated', { tokenUsage: { last: { totalTokens: 30, inputTokens: 0, outputTokens: 0 } } });
    notify('item/completed', { item, completedAtMs: 120 });
    notify('turn/completed', { turn: { id: turnId, status: 'completed', items: [item] } });
  } else if (method === 'turn/start') {
    const threadId = params.threadId;
    const thread = threads.get(threadId);
    assert.ok(thread);
    if (thread.scoped) {
      assert.deepEqual(params.environments, []);
      assert.deepEqual(params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
    } else {
      assert.equal(params.sandboxPolicy, undefined);
      assert.equal(params.permissions, 'tsugimori-chat');
      assert.deepEqual(params.runtimeWorkspaceRoots, ['/tmp/work']);
    }
    assert.equal(params.approvalPolicy, 'never');
    if (settings) {
      const expected = settings[settingsTurn++];
      assert.equal(params.model, expected.model);
      assert.equal(params.effort, expected.effort);
      assert.equal(params.serviceTier, expected.tier);
    } else {
      assert.equal(params.effort, 'low');
    }
    const lines = params.input[0].text.split('\n');
    if (process.env.TEST_CODEX_INPUT_LOG) {
      appendFileSync(process.env.TEST_CODEX_INPUT_LOG, JSON.stringify({ resumed: Boolean(thread.resumed), text: params.input[0].text }) + '\n');
      lines.splice(0, lines.length, lines.findLast((line) => line.startsWith('{"source":"message"')));
    }
    if (thread.fork && thread.ephemeral) {
      const [open, instruction, close] = lines.splice(-3);
      assert.equal(open, '<trusted_turn_instructions>');
      assert.equal(close, '</trusted_turn_instructions>');
      assert.match(JSON.parse(instruction).content, /Answer only this side question/);
    }
    const blocks = lines.map((line) => JSON.parse(line));
    if (!process.env.TEST_CODEX_INPUT_LOG) assert.deepEqual(blocks.map(({ source }) => source), thread.fork || thread.resumed ? ['message'] : ['rule', 'message']);
    const input = blocks.at(-1).content;
    if (!settings) assert.equal(params.model, process.env.TEST_CODEX_DEFAULT_MODEL
      ? undefined
      : input === 'download with text model' ? 'hidden-model' : 'fake-model');
    if (input === 'photo') assert.deepEqual(params.input.slice(1), [
      { type: 'text', text: '{"messageId":"photo","index":0}', text_elements: [] },
      { type: 'image', url: 'data:image/png;base64,AQID' },
    ]);
    if (input === 'after photo') assert.equal(params.input.length, 1);
    if (input === 'quota update') {
      quotaUpdate({
        primary: { usedPercent: 17, windowDurationMins: null, resetsAt: 201 },
        limitName: null,
        rateLimitReachedType: 'rate_limit_reached',
        accountEmail: 'private@example.invalid',
      });
    }
    const turnId = 'turn-' + ++next;
    const notify = (method, parameters) => write({
      method, params: { threadId, turnId, ...parameters },
    });
    const item = { type: 'agentMessage', id: 'reply-' + turnId, text: 'pong', phase: 'final_answer' };
    if (input === 'contract web') {
      item.text = JSON.stringify(thread.web);
      if (thread.web.search === 'cached') {
        const { callId, durationMs, query, url } = webSearch;
        const search = { type: 'webSearch', id: callId, action: { type: 'search', query } };
        notify('item/started', { item: search, startedAtMs: 100 });
        notify('item/completed', {
          item: { ...search, status: 'completed', results: [{ url }] },
          completedAtMs: 100 + durationMs,
        });
      }
    }
    if (input === 'rejected effort') {
      const message = "Unsupported value: 'minimal' is not supported with the 'fake-model' model. Supported values are: 'low', 'medium', and 'max'.";
      answer({ turn: { id: turnId, status: 'inProgress' } });
      notify('turn/completed', {
        turn: { id: turnId, status: 'failed', error: {
          message: 'request failed',
          additionalDetails: 'private request\n' + message,
        } },
      });
      continue;
    }
    if (input === 'busy') {
      if (thread.ephemeral) thread.resumed = true;
      answer({ turn: { id: turnId, status: 'inProgress' } });
      notify('turn/completed', {
        turn: { id: turnId, status: 'failed', error: {
          codexErrorInfo: 'serverOverloaded',
          retryAfterMs: 30,
        } },
      });
      continue;
    }
    const compact = (totalTokens) => {
      const item = { type: 'contextCompaction', id: 'compact-' + turnId };
      notify('thread/tokenUsage/updated', { tokenUsage: { last: { totalTokens, inputTokens: totalTokens - 100, outputTokens: 100 } } });
      notify('item/started', { item, startedAtMs: 100 });
      notify('thread/tokenUsage/updated', { tokenUsage: { modelContextWindow: 500000, last: { totalTokens: 100, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 } } });
      notify('item/completed', { item, completedAtMs: 110 });
    };
    const finish = () => {
      notify('item/agentMessage/delta', { delta: 'po', itemId: item.id });
      notify('item/agentMessage/delta', { delta: 'ng', itemId: item.id });
      notify('item/completed', { item });
      notify('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 200, cachedInputTokens: 90 }, last: { inputTokens: 7, cachedInputTokens: 3, outputTokens: 2 } } });
      if (input === 'post compact') compact(260000);
      notify('turn/completed', { turn: { id: turnId, status: 'completed', items: [item] } });
    };
    if (input === 'crash') {
      answer({ turn: { id: turnId, status: 'inProgress' } });
      process.exit(3);
    }
    if (input === 'wait') {
      // A cancellation can arrive between dispatching turn/start and receiving its ID.
      setTimeout(() => answer({ turn: { id: turnId, status: 'inProgress' } }), 30);
      continue;
    }
    if (input === 'steer') {
      const tool = { id: 'pending-' + turnId, type: 'commandExecution' };
      notify('item/started', { item: tool });
      notify('item/started', { item: { ...item, id: 'comment-' + turnId, phase: 'commentary', text: '' } });
      steering.set(threadId, { turnId, finish: () => {
        notify('item/completed', { item: tool });
        finish();
      } });
      answer({ turn: { id: turnId, status: 'inProgress' } });
      continue;
    }
    if (input === 'late steer') {
      const tool = { id: 'pending-' + turnId, type: 'commandExecution' };
      notify('item/started', { item: tool });
      answer({ turn: { id: turnId, status: 'inProgress' } });
      process.once('message', (message) => {
        assert.equal(message, 'start final');
        notify('item/started', { item: { ...item, text: '' } });
        process.once('message', (message) => {
          assert.equal(message, 'finish');
          finish();
        });
      });
      continue;
    }
    if (input.startsWith('silent ')) {
      answer({ turn: { id: turnId, status: 'inProgress' } });
      notify('item/completed', { item });
      if (input.endsWith(' after tool')) {
        notify('item/completed', { item: { type: 'commandExecution', id: 'tool-' + turnId } });
      }
      const last = { ...item, id: 'second-' + turnId, text: input.includes('empty') ? '' : 'NO_REPLY: already answered' };
      notify('item/completed', { item: last });
      notify('turn/completed', { turn: { id: turnId, status: 'completed', items: [item, last] } });
      continue;
    }
    if (input === 'auto compact') compact(800);
    if (input === 'async compact') compact(260000);
    if (input === 'native compact') compact(405000);
    if (input === 'download with vision' || input === 'download with text model') {
      const [download, schedule] = thread.dynamicTools;
      assert.equal(download.name, 'web_download');
      assert.match(download.description, /^Download a file\n.*exec script.*JSON text.*data:image\/.*image\(\.\.\.\).*without truncating/);
      assert.equal(schedule.name, 'schedule_list');
      assert.equal(schedule.description, 'List schedules');
      const vision = input === 'download with vision';
      answer({ turn: { id: turnId, status: 'inProgress' } });
      const tool = { id: 'download-1', type: 'dynamicToolCall', tool: 'web_download' };
      notify('item/started', { item: tool });
      approvals.set('image-tool', (result) => {
        const normal = '{"path":"download.png"}';
        assert.deepEqual(result, {
          success: true,
          contentItems: vision
            ? [
                { type: 'inputText', text: normal },
                { type: 'inputImage', imageUrl: 'data:image/png;base64,AQID' },
                { type: 'inputImage', imageUrl: 'data:image/jpeg;base64,BAUG' },
              ]
            : [{ type: 'inputText', text: normal + '\nTool result images could not be shown to this model.' }],
        });
        notify('item/completed', { item: { ...tool, ...result } });
        finish();
      });
      write({ id: 'image-tool', method: 'item/tool/call', params: { threadId, turnId, tool: tool.tool, callId: tool.id, arguments: {} } });
      continue;
    }
    if (input === 'exec request tool') {
      answer({ turn: { id: turnId, status: 'inProgress' } });
      approvals.set('exec-request', (result) => {
        assert.deepEqual(result, { success: true, contentItems: [{ type: 'inputText', text: '{"exitCode":0}' }] });
        finish();
      });
      write({ id: 'exec-request', method: 'item/tool/call', params: { threadId, turnId, tool: 'exec_request', arguments: { cmd: ['curl', 'https://second.example'], reason: 'Read the page', domains: ['second.example'] } } });
      continue;
    }
    if (input === 'scheduled tools' || input === 'ephemeral tools' || input === 'fork tools') {
      assert.equal(thread.ephemeral ?? false, input !== 'scheduled tools');
      answer({ turn: { id: turnId, status: 'inProgress' } });
      approvals.set('dynamic-1', (result) => {
        assert.deepEqual(result, { success: true, contentItems: [{ type: 'inputText', text: '["cached"]' }] });
        finish();
      });
      write({ id: 'dynamic-1', method: 'item/tool/call', params: { threadId, turnId, tool: 'schedule_list', arguments: {} } });
      continue;
    }
    if (input === 'approvals') {
      answer({ turn: { id: turnId, status: 'inProgress' } });
      const tool = { id: 'command-1', type: 'commandExecution', command: 'printf pong' };
      notify('item/started', { item: tool });
      const file = { id: 'native-write', type: 'fileChange', changes: [
        { path: '/tmp/work/rules/rule.md', kind: { type: 'add' }, diff: 'New rule\n' },
        { path: '/tmp/work/skills/guide/SKILL.md', kind: { type: 'add' }, diff: 'New skill\n' },
      ] };
      notify('item/started', { item: file });
      const methods = ['commandExecution', 'fileChange', 'permissions'];
      let remaining = methods.length;
      for (const [index, name] of methods.entries()) {
        const approvalId = 'server-' + index;
        approvals.set(approvalId, (result) => {
          if (name === 'permissions') assert.deepEqual(result, { permissions: {}, scope: 'turn' });
          else assert.deepEqual(result, { decision: 'decline' });
          if (name === 'fileChange')
            notify('item/completed', { item: { ...file, status: 'declined' } });
          if (--remaining === 0) {
            notify('item/completed', { item: { ...tool, status: 'completed', aggregatedOutput: 'pong', exitCode: 0 } });
            finish();
          }
        });
        write({ id: approvalId, method: 'item/' + name + '/requestApproval', params: {
          threadId, turnId, itemId: name === 'fileChange' ? file.id : tool.id, cwd: '/tmp/work',
          permissions: { network: { enabled: true }, fileSystem: null },
        } });
      }
    } else {
      // Some frames can be read before the turn/start response settles.
      finish();
      answer({ turn: { id: turnId, status: 'inProgress' } });
    }
  } else if (method === 'turn/steer') {
    const { turnId, finish } = steering.get(params.threadId);
    assert.equal(params.expectedTurnId, turnId);
    assert.deepEqual(params.input[0].text.split('\n').map(JSON.parse), [
      { source: 'system', trust: 'trusted', content: 'Reference only' },
      { source: 'message', trust: 'member', content: 'Tokyo' },
    ]);
    steering.delete(params.threadId);
    answer({ turnId });
    finish();
  } else if (method === 'turn/interrupt') {
    process.send?.('interrupted');
    answer({});
  } else if (typeof id === 'string') {
    const approve = approvals.get(id);
    assert.ok(approve);
    approve(result);
    approvals.delete(id);
  } else {
    throw new Error('Unexpected method');
  }
}
`;

const emptySupplements = async function* () {};
const noInspection = () => Promise.resolve(undefined);
const io: AgentIO = {
  requestApproval: () => Promise.resolve(false),
  supplements: emptySupplements(),
};

async function collect<T>(iterable: AsyncIterable<T>) {
  const events: T[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

function request(
  text: string,
  signal = new AbortController().signal,
  resumeSessionId?: string,
): AgentRequest {
  return {
    context: [
      { source: 'rule', trust: 'trusted', content: 'trusted context' },
      { source: 'message', trust: 'owner', content: text },
    ],
    model: 'fake-model',
    thinking: 'low',
    signal,
    workdir: '/tmp/work',
    tools: [],
    resumeSessionId,
  };
}

test(
  'Codex returns tool images as inputImage items for models with image input',
  { timeout: 5_000 },
  async (t) => {
    const agent = new CodexAgent(
      {
        inspect: noInspection,
        spawn: (_command, _args, options) =>
          spawn(
            process.execPath,
            ['--input-type=module', '--eval', fakeServer],
            options,
          ),
      },
      'codex',
    );
    t.after(() => agent.stop());
    for (const [model, prompt] of [
      ['fake-model', 'download with vision'],
      ['hidden-model', 'download with text model'],
    ] as const) {
      const events = await collect(
        agent.run(
          {
            ...request(prompt),
            model,
            tools: [
              {
                name: 'web.download',
                webReader: true,
                description: 'Download a file',
                returnsImages: true,
                schema: { type: 'object' },
                async run() {
                  return toolResultWithImages({ path: 'download.png' }, [
                    { data: 'AQID', mime: 'image/png' },
                    { data: 'BAUG', mime: 'image/jpeg' },
                  ]);
                },
              },
              {
                name: 'schedule.list',
                description: 'List schedules',
                schema: { type: 'object' },
                async run() {
                  return [];
                },
              },
            ],
          },
          io,
        ),
      );
      assert.deepEqual(events.at(-1), { type: 'text.final', text: 'pong' });
      assert.ok(!events.some(({ type }) => type === 'tool.finished'));
    }
  },
);

test(
  'Codex steers an active turn with a structured reference batch',
  { timeout: 5_000 },
  async (t) => {
    const agent = new CodexAgent(
      {
        inspect: noInspection,
        spawn: (_command, _args, options) =>
          spawn(
            process.execPath,
            ['--input-type=module', '--eval', fakeServer],
            options,
          ),
      },
      'codex',
    );
    t.after(() => agent.stop());
    let delivered = false;
    const events = await collect(
      agent.run(request('steer'), {
        ...io,
        async *contextSupplements() {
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
        },
      }),
    );
    assert.equal(delivered, true);
    assert.ok(
      events.some(
        (event) => event.type === 'text.final' && event.text === 'pong',
      ),
    );
  },
);

test(
  'Codex stops steering at final message start before the turn completes',
  { timeout: 5_000 },
  async (t) => {
    let send: (message: string) => void;
    const finalStarted = Promise.withResolvers<void>();
    let delivered = false;
    const agent = new CodexAgent(
      {
        inspect: noInspection,
        spawn(_command, _args, options) {
          const child = spawn(
            process.execPath,
            ['--input-type=module', '--eval', fakeServer],
            { ...options, stdio: ['pipe', 'pipe', 'ignore', 'ipc'] },
          );
          send = (message) => child.send(message);
          return child;
        },
      },
      'codex',
    );
    t.after(() => agent.stop());
    const events = await collect(
      agent.run(request('late steer'), {
        ...io,
        contextFinished: finalStarted.resolve,
        async *contextSupplements(signal) {
          send('start final');
          await finalStarted.promise;
          assert.equal(signal.aborted, true);
          try {
            yield {
              blocks: [{ source: 'message', trust: 'member', content: 'Late' }],
              delivered: () => {
                delivered = true;
              },
            };
          } finally {
            send('finish');
          }
        },
      }),
    );
    assert.equal(delivered, false);
    assert.deepEqual(events.at(-1), { type: 'text.final', text: 'pong' });
  },
);

test('Codex recovers an answer after a silent response within the same tool round', async (t) => {
  const agent = new CodexAgent(
    {
      inspect: noInspection,
      spawn: (_command, _args, options) =>
        spawn(
          process.execPath,
          ['--input-type=module', '--eval', fakeServer],
          options,
        ),
    },
    'codex',
  );
  t.after(() => agent.stop());
  for (const last of ['no reply', 'empty']) {
    for (const interveningTool of [false, true]) {
      const suffix = interveningTool ? ' after tool' : '';
      const events = await collect(
        agent.run(request(`silent ${last}${suffix}`), io),
      );
      const text = interveningTool
        ? last === 'empty'
          ? ''
          : 'NO_REPLY: already answered'
        : 'pong';
      assert.deepEqual(
        events.filter(({ type }) => type === 'text.final'),
        text ? [{ type: 'text.final', text }] : [],
      );
    }
  }
});

test('Codex removes silent output segments and retains the first reason', () => {
  for (const [messages, expected] of [
    [['NO_REPLY: first\n\nreal reply'], 'real reply'],
    [['NO_REPLY: first', 'real reply'], 'real reply'],
    [['NO_REPLY: first', 'NO_REPLY: second'], 'NO_REPLY: first'],
  ] as const) {
    const output = new TurnOutput();
    const items = messages.map((text, index) => ({
      id: String(index),
      phase: 'final_answer',
      text,
      type: 'agentMessage',
    }));
    assert.equal(output.final({ items }), expected);
    assert.equal(
      new TurnOutput(new Set(), true).final({ items }),
      messages.join('\n'),
    );
  }
});

test(
  'applies model, effort and service tier to Codex threads and restores native defaults on resume',
  { timeout: 5_000 },
  async (t) => {
    const agent = new CodexAgent(
      {
        inspect: noInspection,
        spawn(_command, _args, options) {
          return spawn(
            process.execPath,
            ['--input-type=module', '--eval', fakeServer],
            {
              ...options,
              env: { ...options.env, TEST_CODEX_AGENT_SETTINGS: '1' },
            },
          );
        },
      },
      'codex',
    );
    t.after(() => agent.stop());
    const input = request('settings');
    const native = (
      await collect(
        agent.run(
          { ...input, model: 'configured-model', serviceTier: 'fast' },
          io,
        ),
      )
    ).find((event) => event.type === 'sessionId');
    assert.ok(native);
    const resume = { ...input, resumeSessionId: native.sessionId };
    const changed = await collect(
      agent.run(
        {
          ...resume,
          model: 'chat-model',
          thinking: 'xhigh',
          serviceTier: 'default',
        },
        io,
      ),
    );
    assert.deepEqual(changed[0], native);
    const cleared = { ...resume, model: 'default', thinking: undefined };
    const reset = await collect(agent.run(cleared, io));
    assert.deepEqual(reset[0], native);
    assert.deepEqual(agent.describeSession(native.sessionId, cleared), {
      model: 'fake-model',
      effort: 'medium',
      serviceTier: null,
    });
  },
);

test(
  'Codex gives a resumed thread the data blocks of its turn, and leaves out the history it has',
  { timeout: 5_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'tsugimori-codex-input-'));
    const log = join(root, 'input.jsonl');
    const agent = new CodexAgent(
      {
        inspect: noInspection,
        spawn: (_command, _args, options) =>
          spawn(
            process.execPath,
            ['--input-type=module', '--eval', fakeServer],
            { ...options, env: { ...options.env, TEST_CODEX_INPUT_LOG: log } },
          ),
      },
      'codex',
    );
    t.after(async () => {
      await agent.stop();
      await rm(root, { recursive: true, force: true });
    });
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
    const summary = {
      source: 'summary',
      trust: 'untrusted',
      content: 'Earlier turns discussed an example cache.',
    } as const;
    const base = request('what is next?');
    const [rule, message] = base.context;
    const input = {
      ...base,
      context: [rule!, summary, instruction, review, message!],
    };
    const native = (await collect(agent.run(input, io))).find(
      (event) => event.type === 'sessionId',
    );
    assert.ok(native);
    await collect(
      agent.run({ ...input, resumeSessionId: native.sessionId }, io),
    );
    const line = (block: { content: string; source: string; trust: string }) =>
      JSON.stringify({
        source: block.source,
        trust: block.trust,
        content: block.content,
      });
    const turnEnd = [
      line(review),
      line(message!),
      '<trusted_turn_instructions>',
      line(instruction),
      '</trusted_turn_instructions>',
    ];
    const logged = (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map((entry) => JSON.parse(entry) as unknown);
    assert.deepEqual(logged, [
      {
        resumed: false,
        text: [line(rule!), line(summary), ...turnEnd].join('\n'),
      },
      { resumed: true, text: turnEnd.join('\n') },
    ]);
  },
);

test(
  'passes Codex compaction config and tracks automatic and manual compaction',
  { timeout: 5_000 },
  async (t) => {
    const agent = new CodexAgent(
      {
        inspect: noInspection,
        spawn(_command, _args, options) {
          return spawn(
            process.execPath,
            ['--input-type=module', '--eval', fakeServer],
            {
              ...options,
              env: { ...options.env, TEST_CODEX_NATIVE_LIMIT: '300000' },
            },
          );
        },
      },
      'codex',
      { compactAt: 150_000 },
    );
    t.after(() => agent.stop());
    const input = request('auto compact');
    const events = await collect(agent.run(input, io));
    assert.deepEqual(
      events.flatMap((event) =>
        event.type === 'usage' ? [event.contextTokens] : [],
      ),
      [800, 100, null],
    );
    assert.deepEqual(
      events.filter(({ type }) => type === 'compaction'),
      [
        {
          type: 'compaction',
          trigger: 'native',
          tokensBefore: 800,
          tokensAfter: 100,
          durationMs: 10,
        },
      ],
    );
    const session = events.find((event) => event.type === 'sessionId');
    assert.ok(session);
    assert.deepEqual(
      await agent.compact({ ...input, sessionId: session.sessionId }),
      {
        status: 'compacted',
        tokensBefore: 100,
        tokensAfter: 30,
        durationMs: 20,
      },
    );
  },
);

test('derives the native safety limit and caps it at the model context window', () => {
  assert.equal(nativeCompactionLimit(1), 150_001);
  assert.equal(nativeCompactionLimit(250_000), 400_000);
  assert.equal(nativeCompactionLimit(300_001), 480_002);
  assert.equal(nativeCompactionLimit(250_000, 200_000), 200_000);
});

const compactionCases = [
  {
    mode: 'post-turn',
    available: true,
    post: true,
    compactAt: 1,
    limit: 150_001,
    timing: { features: { async_compaction: false }, postTurn: 1 },
  },
  {
    mode: 'async',
    enabled: true,
    available: true,
    post: true,
    compactAt: 250_000,
    limit: 400_000,
    timing: {
      features: {
        async_compaction: {
          enabled: true,
          model_async_compact_threshold_percent: 50,
        },
        async_compaction_root_only: true,
      },
      postTurn: 0,
    },
  },
  {
    mode: 'post-turn',
    enabled: true,
    post: true,
    defaultModel: true,
    compactAt: 800_000,
    limit: 500_000,
    timing: { postTurn: 100 },
  },
  {
    mode: 'unsupported',
    enabled: true,
    removed: true,
    compactAt: 250_000,
    limit: 400_000,
    timing: {},
  },
] as const;

for (const scenario of compactionCases) {
  const { mode, limit, timing, compactAt } = scenario;
  const enabled = 'enabled' in scenario && scenario.enabled;
  const defaultModel = 'defaultModel' in scenario && scenario.defaultModel;
  const inspect = async ([command]: string[]) => {
    if (command === 'features') {
      if ('available' in scenario)
        return 'async_compaction under development false\nasync_compaction_root_only under development false';
      return 'removed' in scenario ? 'async_compaction removed false' : '';
    }
    if (command === 'app-server') return 'post' in scenario ? '{}' : undefined;
    if (command === 'debug')
      return JSON.stringify({
        models: [{ slug: 'fake-model', context_window: 500_000 }],
      });
    throw new Error(`Unexpected Codex inspection command ${command}`);
  };

  test(
    `selects Codex ${mode} timing at compactAt ${compactAt}`,
    { timeout: 5_000 },
    async (t) => {
      const agent = new CodexAgent(
        {
          inspect,
          spawn(_command, _args, options) {
            return spawn(
              process.execPath,
              ['--input-type=module', '--eval', fakeServer],
              {
                ...options,
                env: {
                  ...options.env,
                  TEST_CODEX_DEFAULT_MODEL: defaultModel ? '1' : undefined,
                  TEST_CODEX_NATIVE_LIMIT: String(limit),
                  TEST_CODEX_TIMING: JSON.stringify(timing),
                },
              },
            );
          },
        },
        'codex',
        { asyncCompaction: enabled, compactAt },
      );
      t.after(() => agent.stop());
      const prompt =
        mode === 'async'
          ? 'async compact'
          : mode === 'post-turn'
            ? 'post compact'
            : 'native compact';
      const input = request(prompt);
      const events = await collect(
        agent.run(
          { ...input, model: defaultModel ? 'default' : input.model },
          io,
        ),
      );
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === 'compaction' ? [event.trigger] : [],
        ),
        [mode === 'unsupported' ? 'native' : mode],
      );
      const usage = events.filter((event) => event.type === 'usage');
      assert.deepEqual(
        usage.find((event) => event.contextTokens === 100),
        { type: 'usage', contextTokens: 100, contextWindow: 500_000 },
      );
      if (mode === 'post-turn') assert.equal(usage.at(-1)?.contextTokens, 100);
      if (mode === 'async') {
        const events = await collect(agent.run(request('native compact'), io));
        assert.ok(
          events.some(
            (event) =>
              event.type === 'compaction' && event.trigger === 'native',
          ),
        );
      }

      const ctx: CheckContext = {
        runtimeDir: '/tmp/runtime/agent-codex',
        arch: process.arch,
        platform: process.platform,
        workspace: '/tmp/work',
        entry: {
          id: 'codex',
          kind: 'codex',
          options: { asyncCompaction: enabled },
        },
        credential: () => undefined,
        fetch,
        async runCommand([, command, ...args]) {
          const stdout =
            command === '--version'
              ? 'codex-cli 0.170.0'
              : command === 'login'
                ? ''
                : await inspect([command!, ...args]);
          return {
            exitCode: stdout === undefined ? 1 : 0,
            stderr: '',
            stdout: stdout ?? '',
          };
        },
      };
      const reports = await codexChecks(ctx);
      // Doctor and setup show ok items too, so each one needs zh-TW text.
      for (const { id, localized } of reports)
        assert.ok(localized?.['zh-TW']?.detail, id);
      const report = reports.find(({ id }) => id === 'codex-compaction');
      assert.equal(report?.status, mode === 'unsupported' ? 'warn' : 'ok');
      assert.match(
        report?.detail ?? '',
        new RegExp(mode === 'unsupported' ? 'does not support' : mode, 'i'),
      );
      assert.match(report?.localized?.['zh-TW']?.detail ?? '', /壓縮/);
    },
  );
}

test(
  'maps Codex method-not-found to unsupported compaction',
  { timeout: 5_000 },
  async (t) => {
    const agent = new CodexAgent(
      {
        inspect: noInspection,
        spawn(_command, _args, options) {
          return spawn(
            process.execPath,
            ['--input-type=module', '--eval', fakeServer],
            {
              ...options,
              env: { ...options.env, TEST_CODEX_NO_COMPACT: '1' },
            },
          );
        },
      },
      'codex',
    );
    t.after(() => agent.stop());
    assert.deepEqual(
      await agent.compact({ ...request(''), sessionId: 'thread-1' }),
      { status: 'unsupported' },
    );
  },
);

test(
  'streams and resumes Codex turns with protected chat paths and declines native permission escalations',
  { timeout: 5_000 },
  async (t) => {
    let spawns = 0;
    const agent = new CodexAgent(
      {
        inspect: noInspection,
        spawn(command, args, options) {
          spawns++;
          assert.equal(command, 'fake-codex');
          assert.deepEqual(args, [
            'app-server',
            '--listen',
            'stdio://',
            '-c',
            'skills.include_instructions=false',
            '-c',
            'skills.bundled.enabled=false',
            '-c',
            'cloud.skills.enabled=false',
            '-c',
            'features.skill_search=false',
          ]);
          assert.equal(options.env?.CODEX_HOME, '/tmp/fake-codex-home');
          return spawn(
            process.execPath,
            ['--input-type=module', '--eval', fakeServer],
            { ...options, env: { ...options.env, TEST_CODEX_WORKSPACE: '1' } },
          );
        },
      },
      'codex:example',
      {
        command: 'fake-codex',
        codexHome: '/tmp/fake-codex-home',
        workspace: '/tmp/gateway',
      },
    );
    t.after(() => agent.stop());
    assert.deepEqual(await agent.listModels(), []);
    assert.equal(await agent.thinkingLevels(), undefined);
    await agent.start();
    assert.deepEqual(await agent.listModels(), [
      'fake-model',
      'alternate',
      'fake-image-nano',
      'fake-review-mini',
    ]);
    assert.equal(await agent.reviewerModel(), 'fake-review-mini');
    assert.equal(await agent.economyModel(), 'fake-image-nano');
    const levels = ['low', 'medium', 'high', 'xhigh', 'max'];
    for (const model of [undefined, 'default', 'fake-model', 'fake-model-id'])
      assert.deepEqual(await agent.thinkingLevels(model), levels);
    assert.deepEqual(await agent.thinkingLevels('alternate'), ['minimal']);
    assert.deepEqual(await agent.thinkingLevels('hidden-model'), []);
    assert.equal(await agent.thinkingLevels('uncataloged-efforts'), undefined);
    assert.equal(await agent.thinkingLevels('unknown-model'), undefined);
    assert.equal(agent.describeQuota(), undefined);

    const seen: string[] = [];
    const events = await collect(
      agent.run(request('approvals'), {
        ...io,
        requestApproval() {
          throw new Error('Unexpected host approval');
        },
        reportToolDenial: (id) => {
          seen.push(id);
        },
      }),
    );
    assert.deepEqual(seen, ['command-1', 'native-write', 'command-1']);
    assert.deepEqual(
      events.flatMap((event) =>
        event.type === 'approval.requested' ? [event.request.action] : [],
      ),
      ['codex.command', 'codex.file_change', 'codex.permissions'],
    );
    assert.deepEqual(
      events
        .filter((event) => event.type === 'text.delta')
        .map((event) => event.text),
      ['po', 'ng'],
    );
    assert.deepEqual(events.at(-1), { type: 'text.final', text: 'pong' });
    assert.ok(
      events.some(
        (event) =>
          event.type === 'tool.started' &&
          event.name === 'command' &&
          (event.args as { command?: string })?.command === 'printf pong',
      ),
    );
    assert.ok(
      events.some(
        (event) =>
          event.type === 'tool.finished' &&
          event.status === 'ok' &&
          event.result === 'pong',
      ),
    );
    assert.ok(
      events.some(
        (event) =>
          event.type === 'usage' &&
          event.inputTokens === 7 &&
          event.outputTokens === 2 &&
          event.cachedInputTokens === 3 &&
          event.cacheWriteTokens === undefined,
      ),
    );
    const native = events.find((event) => event.type === 'sessionId');
    assert.ok(native);
    assert.deepEqual(agent.describeSession(native.sessionId), {
      serviceTier: 'fast',
    });
    const [resumed, separate] = await Promise.all([
      collect(agent.run(request('new turn', undefined, native.sessionId), io)),
      collect(agent.run(request('second conversation'), io)),
    ]);
    assert.deepEqual(resumed[0], native);
    assert.notDeepEqual(separate[0], native);
    assert.deepEqual(resumed.at(-1), { type: 'text.final', text: 'pong' });
    assert.deepEqual(separate.at(-1), { type: 'text.final', text: 'pong' });
    assert.deepEqual(agent.describeSession(native.sessionId), {
      serviceTier: 'default',
    });
    const separateSession = separate.find(
      (event) => event.type === 'sessionId',
    );
    assert.ok(separateSession);
    assert.deepEqual(agent.describeSession(separateSession.sessionId), {
      serviceTier: 'fast',
    });
    await collect(agent.run(request('new turn', undefined, 'thread-null'), io));
    assert.deepEqual(agent.describeSession('thread-null'), {
      serviceTier: null,
    });
    await assert.rejects(collect(agent.run(request('rejected effort'), io)), {
      message:
        "Unsupported value: 'minimal' is not supported with the 'fake-model' model. Supported values are: 'low', 'medium', and 'max'.",
    });
    assert.equal(spawns, 1);
  },
);

test(
  'seeds Codex quota once and merges sparse account notifications',
  { timeout: 5_000 },
  async (t) => {
    const agent = new CodexAgent(
      {
        inspect: noInspection,
        spawn: (_command, _args, options) =>
          spawn(
            process.execPath,
            ['--input-type=module', '--eval', fakeServer],
            {
              ...options,
              env: { ...options.env, TEST_CODEX_QUOTA: '1' },
            },
          ),
      },
      'codex',
    );
    t.after(() => agent.stop());
    const events = await collect(agent.run(request('initial quota'), io));
    const session = events.find((event) => event.type === 'sessionId');
    assert.ok(session);
    const initial = {
      primary: { usedPercent: 11, windowDurationMins: 300, resetsAt: 101 },
      secondary: { usedPercent: 23, windowDurationMins: 10_080, resetsAt: 102 },
      limitName: 'Codex',
      planType: 'pro',
      rateLimitReachedType: undefined,
    };
    assert.deepEqual(agent.describeQuota(), initial);
    await collect(
      agent.run(request('quota update', undefined, session.sessionId), io),
    );
    assert.deepEqual(agent.describeQuota(), {
      ...initial,
      primary: { ...initial.primary, usedPercent: 17, resetsAt: 201 },
      rateLimitReachedType: 'rate_limit_reached',
    });
  },
);

test(
  'uses the Codex review model and luna models from the current catalog',
  { timeout: 5_000 },
  async (t) => {
    const agent = new CodexAgent(
      {
        inspect: noInspection,
        spawn: (_command, _args, options) =>
          spawn(
            process.execPath,
            ['--input-type=module', '--eval', fakeServer],
            {
              ...options,
              env: { ...options.env, TEST_CODEX_CATALOG: 'current' },
            },
          ),
      },
      'codex',
    );
    t.after(() => agent.stop());
    await agent.start();
    assert.equal(await agent.reviewerModel(), 'codex-auto-review');
    assert.equal(await agent.economyModel(), 'gpt-6-luna');
  },
);

test(
  'continues running after Codex quota read fails',
  { timeout: 5_000 },
  async (t) => {
    const agent = new CodexAgent(
      {
        inspect: noInspection,
        spawn: (_command, _args, options) =>
          spawn(
            process.execPath,
            ['--input-type=module', '--eval', fakeServer],
            {
              ...options,
              env: { ...options.env, TEST_CODEX_QUOTA_ERROR: '-32000' },
            },
          ),
      },
      'codex',
    );
    t.after(() => agent.stop());
    const events = await collect(agent.run(request('work without quota'), io));
    assert.deepEqual(events.at(-1), { type: 'text.final', text: 'pong' });
    assert.equal(agent.describeQuota(), undefined);
  },
);

test(
  'interrupts an aborted turn and reconnects after a process crash',
  { timeout: 5_000 },
  async (t) => {
    let spawns = 0;
    const interrupted = Promise.withResolvers<void>();
    const agent = new CodexAgent(
      {
        inspect: noInspection,
        spawn(_command, _args, options) {
          spawns++;
          const child = spawn(
            process.execPath,
            ['--input-type=module', '--eval', fakeServer],
            {
              ...options,
              stdio: ['pipe', 'pipe', 'ignore', 'ipc'],
            },
          );
          child.on('message', (message) => {
            if (message === 'interrupted') interrupted.resolve();
          });
          return child;
        },
      },
      'codex',
    );
    t.after(() => agent.stop());
    await agent.start();
    const controller = new AbortController();
    const iterator = agent
      .run(request('wait', controller.signal), io)
      [Symbol.asyncIterator]();
    const first = await iterator.next();
    assert.equal(first.value.type, 'sessionId');
    assert.equal((await iterator.next()).value.type, 'model');
    const pending = iterator.next();
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    await interrupted.promise;

    await assert.rejects(collect(agent.run(request('crash'), io)), {
      code: 'network',
      message: /Codex app-server exited/,
    });
    const resumed = await collect(agent.run(request('after crash'), io));
    assert.deepEqual(resumed.at(-1), { type: 'text.final', text: 'pong' });
    assert.equal(spawns, 2);
    await agent.stop();
    await delay(300);
    assert.equal(spawns, 2);
  },
);

test(
  'Codex retains a failed ephemeral thread for the task to retry',
  { timeout: 5_000 },
  async (t) => {
    const agent = new CodexAgent(
      {
        inspect: noInspection,
        spawn: (_command, _args, options) =>
          spawn(
            process.execPath,
            ['--input-type=module', '--eval', fakeServer],
            options,
          ),
      },
      'codex',
    );
    t.after(() => agent.stop());
    const [mainSession] = await collect(agent.run(request('main'), io));
    assert.ok(mainSession?.type === 'sessionId');
    const lifetime = new AbortController();
    const taskIO = { ...io, sessionSignal: lifetime.signal };
    const failed = agent
      .run({ ...request('busy'), ephemeral: true }, taskIO)
      [Symbol.asyncIterator]();
    const { value: session } = await failed.next();
    assert.equal(session.type, 'sessionId');
    assert.equal((await failed.next()).value.type, 'model');
    await assert.rejects(failed.next(), {
      code: 'overloaded',
      details: { retryAfterMs: 30 },
    });
    const retried = await collect(
      agent.run(
        {
          ...request('retry'),
          ephemeral: true,
          resumeSessionId: session.sessionId,
        },
        taskIO,
      ),
    );
    assert.deepEqual(retried[0], session);
    assert.deepEqual(retried.at(-1), { type: 'text.final', text: 'pong' });
    lifetime.abort();
    const next = await collect(
      agent.run(request('after retry', undefined, mainSession.sessionId), io),
    );
    assert.deepEqual(next[0], mainSession);
  },
);

test(
  'Codex sends sandbox network requests through the gateway exec.request tool and its approval card',
  { timeout: 5000 },
  async (t) => {
    const agent = new CodexAgent(
      {
        inspect: noInspection,
        spawn(_command, _args, options) {
          return spawn(
            process.execPath,
            ['--input-type=module', '--eval', fakeServer],
            options,
          );
        },
      },
      'codex',
    );
    t.after(() => agent.stop());
    const calls: unknown[] = [];
    await collect(
      agent.run(
        {
          ...request('exec request tool'),
          sandbox: {
            workdir: '/tmp/work',
            writable: ['/tmp/work'],
            denyRead: ['/tmp/work/.git'],
          },
          tools: [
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
        },
        io,
      ),
    );
    // The gateway tool decides on the card, so Codex shares the same flow.
    assert.deepEqual(calls, [
      {
        cmd: ['curl', 'https://second.example'],
        reason: 'Read the page',
        domains: ['second.example'],
      },
    ]);
  },
);

test(
  'scoped Codex threads expose framework tools, unload ephemeral forks and resume the parent',
  { timeout: 5000 },
  async (t) => {
    const agent = new CodexAgent(
      {
        inspect: noInspection,
        spawn(_command, _args, options) {
          return spawn(
            process.execPath,
            ['--input-type=module', '--eval', fakeServer],
            options,
          );
        },
      },
      'codex',
    );
    t.after(() => agent.stop());
    let calls = 0;
    const scoped: AgentRequest = {
      ...request('scheduled tools'),
      sandbox: {
        workdir: '/tmp/work',
        writable: ['/tmp/work'],
        denyRead: ['/tmp/work/.git'],
      },
      tools: [
        {
          name: 'schedule.list',
          description: 'List schedules',
          schema: { type: 'object' },
          async run(args) {
            assert.deepEqual(args, {});
            calls++;
            return ['cached'];
          },
        },
      ],
    };
    const events = await collect(agent.run(scoped, io));
    const first = events.find((event) => event.type === 'sessionId');
    assert.ok(first);
    assert.equal(calls, 1);
    assert.equal(agent.acceptsSession(first.sessionId, scoped.tools), true);
    assert.equal(agent.acceptsSession(first.sessionId, []), false);
    const oneOff = await collect(
      agent.run(
        {
          ...scoped,
          ...request('ephemeral tools'),
          tools: scoped.tools,
          ephemeral: true,
        },
        io,
      ),
    );
    const temporary = oneOff.find((event) => event.type === 'sessionId');
    assert.ok(temporary);
    assert.notEqual(temporary.sessionId, first.sessionId);
    assert.equal(agent.describeSession(temporary.sessionId), undefined);
    const fork = await collect(
      agent.run(
        {
          ...scoped,
          forkSessionId: first.sessionId,
          ephemeral: true,
          context: [
            {
              scope: 'turn',
              source: 'system',
              trust: 'trusted',
              content: 'Answer only this side question.',
            },
            { source: 'message', trust: 'owner', content: 'fork tools' },
          ],
        },
        io,
      ),
    );
    const child = fork.find((event) => event.type === 'sessionId');
    assert.match(child?.sessionId ?? '', /fork-\d+$/);
    assert.equal(agent.describeSession(child!.sessionId), undefined);
    const resumed = await collect(
      agent.run({ ...scoped, resumeSessionId: first.sessionId }, io),
    );
    assert.deepEqual(resumed.at(0), first);
    const durableFork = await collect(
      agent.run({ ...scoped, forkSessionId: first.sessionId }, io),
    );
    const durableChild = durableFork.find(
      (event) => event.type === 'sessionId',
    );
    assert.match(durableChild?.sessionId ?? '', /fork-\d+$/);
    assert.ok(agent.describeSession(durableChild!.sessionId));
    const resumedChild = await collect(
      agent.run({ ...scoped, resumeSessionId: durableChild!.sessionId }, io),
    );
    assert.deepEqual(resumedChild.at(0), durableChild);
    assert.equal(calls, 6);
  },
);

test('clears the reached quota flag when an update sets it to null', () => {
  const reached = mergeQuota(undefined, {
    primary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: 1 },
    rateLimitReachedType: 'rate_limit_reached',
  });
  assert.equal(reached?.rateLimitReachedType, 'rate_limit_reached');
  const partial = mergeQuota(reached, { primary: { usedPercent: 99 } });
  assert.equal(partial?.rateLimitReachedType, 'rate_limit_reached');
  const recovered = mergeQuota(partial, {
    primary: { usedPercent: 4 },
    rateLimitReachedType: null,
  });
  assert.equal(recovered?.rateLimitReachedType, undefined);
  assert.equal(recovered?.primary?.usedPercent, 4);
  assert.equal(recovered?.primary?.windowDurationMins, 10_080);
});

test('Codex approval descriptions format file paths and retain the original scope', () => {
  const output = new TurnOutput();
  const cwd = '/host/workspace/chat';
  const itemId = 'changed-file';
  const changes = [
    {
      path: `${cwd}/docs/draft.md`,
      kind: { type: 'update', move_path: '/host/workspace/archive/draft.md' },
      diff: '+new text',
    },
    {
      path: '/host/private/report.md',
      kind: { type: 'add' },
      diff: '+report',
    },
  ];
  output.events({
    method: 'item/started',
    params: { item: { id: itemId, type: 'fileChange', changes } },
  });
  const grantRoot = '/host/workspace/archive';
  const pattern = `${grantRoot}/**/*.md`;
  const approval = output.approval(
    {
      method: 'item/fileChange/requestApproval',
      id: 'approval',
      params: { grantRoot, itemId },
    },
    cwd,
  );
  assert.ok(approval);
  assert.equal(approval.action, 'codex.file_change');
  assert.ok(typeof approval.description === 'function');
  const paths = new Map([
    [cwd, '.'],
    [changes[0]!.path, 'docs/draft.md'],
    [changes[0]!.kind.move_path!, 'archive/draft.md'],
    [changes[1]!.path, 'report.md'],
    [grantRoot, 'archive'],
    [pattern, 'archive/**/*.md'],
  ]);
  const displayPath = (path: string) => {
    const displayed = paths.get(path);
    assert.ok(displayed, path);
    return displayed;
  };
  assert.deepEqual(JSON.parse(approval.description(displayPath)), {
    cwd: '.',
    details: {
      grantRoot: 'archive',
      changes: [
        {
          path: 'docs/draft.md',
          kind: { type: 'update', move_path: 'archive/draft.md' },
          diff: '+new text',
        },
        { path: 'report.md', kind: { type: 'add' }, diff: '+report' },
      ],
    },
  });
  const scope = JSON.stringify({ cwd, details: { grantRoot, changes } });
  assert.deepEqual(approval.resource, {
    type: 'project',
    id: createHash('sha256').update(scope).digest('hex'),
  });

  const permissions = output.approval(
    {
      method: 'item/permissions/requestApproval',
      id: 'permissions',
      params: {
        permissions: {
          fileSystem: {
            read: ['docs/draft.md'],
            write: [grantRoot],
            entries: [
              { path: { type: 'path', path: grantRoot }, access: 'write' },
              { path: { type: 'glob_pattern', pattern }, access: 'read' },
            ],
          },
        },
      },
    },
    cwd,
  );
  assert.ok(typeof permissions?.description === 'function');
  assert.deepEqual(JSON.parse(permissions.description(displayPath)), {
    cwd: '.',
    details: {
      fileSystem: {
        read: ['docs/draft.md'],
        write: ['archive'],
        entries: [
          { path: { type: 'path', path: 'archive' }, access: 'write' },
          {
            path: { type: 'glob_pattern', pattern: 'archive/**/*.md' },
            access: 'read',
          },
        ],
      },
    },
  });

  const command = output.approval(
    {
      method: 'item/commandExecution/requestApproval',
      id: 'command',
      params: { command: 'printf example', cwd: grantRoot },
    },
    cwd,
  );
  assert.ok(typeof command?.description === 'function');
  assert.deepEqual(JSON.parse(command.description(displayPath)), {
    cwd: 'archive',
    details: { command: 'printf example' },
  });
});

test('maps visible Codex reasoning summaries once and ignores hidden reasoning', () => {
  const output = new TurnOutput();
  const itemId = 'reasoning-1';
  assert.deepEqual(
    output.events({
      method: 'item/reasoning/summaryTextDelta',
      params: { itemId, summaryIndex: 0, delta: 'Visible' },
    }),
    [{ type: 'reasoning', text: 'Visible' }],
  );
  assert.deepEqual(
    output.events({
      method: 'item/reasoning/textDelta',
      params: { itemId, delta: 'Hidden' },
    }),
    [],
  );
  assert.deepEqual(
    output.events({
      method: 'item/completed',
      params: {
        item: {
          id: itemId,
          type: 'reasoning',
          summary: ['Visible', 'More visible text'],
          content: ['Hidden'],
        },
      },
    }),
    [{ type: 'reasoning', text: '\n\nMore visible text' }],
  );
});

test(
  'Codex sends inline image URLs without a local file',
  { timeout: 5_000 },
  async (t) => {
    const agent = new CodexAgent(
      {
        inspect: noInspection,
        spawn(_command, _args, options) {
          return spawn(
            process.execPath,
            ['--input-type=module', '--eval', fakeServer],
            options,
          );
        },
      },
      'codex',
    );
    t.after(() => agent.stop());
    const events = await collect(
      agent.run(
        {
          ...request('photo'),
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
    const session = events.find((event) => event.type === 'sessionId');
    assert.ok(session);
    await collect(
      agent.run(request('after photo', undefined, session.sessionId), io),
    );
  },
);

function codexWebConfiguration(events: readonly AgentEvent[]): {
  method: string;
  search: string;
  tools?: string[];
} {
  const reply = events.find((event) => event.type === 'text.final');
  assert.ok(reply);
  return JSON.parse(reply.text);
}

test('Codex conforms to the agent contract', { timeout: 5000 }, async (t) => {
  let processes = 0;
  const agent = new CodexAgent(
    {
      inspect: noInspection,
      spawn(_command, _args, options) {
        processes++;
        return spawn(
          process.execPath,
          ['--input-type=module', '--eval', fakeServer],
          {
            ...options,
            env: {
              ...options.env,
              TEST_CODEX_WEB_SEARCH: JSON.stringify(agentWebSearchSample),
            },
          },
        );
      },
    },
    'codex',
  );
  const webRequest = request('contract web');
  webRequest.sandbox = {
    workdir: webRequest.workdir,
    writable: [webRequest.workdir],
    denyRead: [],
  };
  const events = await checkAgentContract({
    create: () => agent,
    io,
    request: request('contract'),
    failure: {
      request: request('rejected effort'),
      code: 'invalid_request',
      expected: /not supported|does not support/i,
    },
    web: {
      nativeSearch: true,
      request: webRequest,
      readTools(events) {
        const { search, tools } = codexWebConfiguration(events);
        assert.ok(search === 'cached' || search === 'disabled');
        const gatewayFetch = tools?.includes('web_fetch') ?? false;
        const gatewayBrowse = tools?.includes('web_browse') ?? false;
        assert.deepEqual(
          tools,
          gatewayFetch ? ['web_fetch', 'web_browse'] : undefined,
        );
        return {
          nativeSearch: search === 'cached',
          gatewayBrowse,
          gatewayFetch,
        };
      },
    },
  });
  assert.equal(
    processes,
    2,
    'Repeated starts share a process until the connector stops',
  );
  assert.ok(events.some((event) => event.type === 'sessionId'));
  assert.ok(events.some((event) => event.type === 'usage'));

  await t.test('web policy changes replace a Codex thread', async (t) => {
    t.after(() => agent.stop());
    let previous: string | undefined;
    for (const web of [
      { search: true, fetch: true },
      { search: true, fetch: false },
      { search: false, fetch: false },
      { search: false, fetch: true },
    ]) {
      const input = {
        ...webRequest,
        web,
        tools: [agentWebFetchFixture, agentWebBrowseFixture],
      };
      const fresh = await collect(
        agent.run({ ...input, resumeSessionId: previous }, io),
      );
      const session = fresh.find((event) => event.type === 'sessionId');
      assert.ok(session);
      const search = web.search ? 'cached' : 'disabled';
      assert.deepEqual(codexWebConfiguration(fresh), {
        method: 'thread/start',
        search,
        ...(web.fetch && { tools: ['web_fetch', 'web_browse'] }),
      });
      assert.notEqual(session.sessionId, previous);
      const resumed = await collect(
        agent.run({ ...input, resumeSessionId: session.sessionId }, io),
      );
      assert.deepEqual(
        resumed.find((event) => event.type === 'sessionId'),
        session,
      );
      assert.deepEqual(codexWebConfiguration(resumed), {
        method: 'thread/resume',
        search,
      });
      previous = session.sessionId;
    }
  });
});

test(
  'records why the Codex app-server exited and logs failed reconnects in full',
  { timeout: 5_000 },
  async (t) => {
    const logged: [string, unknown][] = [];
    const reconnected = Promise.withResolvers<void>();
    const agent = new CodexAgent(
      {
        inspect: noInspection,
        spawn: (_command, _args, options) =>
          spawn(
            process.execPath,
            [
              '--eval',
              'process.stderr.write("panic: config is invalid\\n"); setTimeout(() => process.exit(3), 50)',
            ],
            options,
          ),
      },
      'codex',
      {
        logError(event, error) {
          logged.push([event, error]);
          reconnected.resolve();
        },
      },
    );
    t.after(() => agent.stop());
    await assert.rejects(agent.start(), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /exited \(3\)/);
      assert.ok(error.cause instanceof Error);
      assert.match(error.cause.message, /panic: config is invalid/);
      return true;
    });
    await reconnected.promise;
    const [event, error] = logged[0]!;
    assert.equal(event, 'codex.connect_failed');
    assert.ok(error instanceof Error);
    assert.ok(error.cause instanceof Error);
    assert.match(error.cause.message, /panic: config is invalid/);
  },
);

test('keeps the raw Codex turn error as the failure cause', () => {
  const error = {
    message: 'stream disconnected before completion',
    additionalDetails: 'upstream 502',
  };
  const failure = codexTurnFailure({ status: 'failed', error });
  assert.equal(failure.message, 'Codex turn failed (unknown)');
  assert.equal(failure.cause, error);
});

test(
  'Codex receives a message with its source and trust first and the compact message fields',
  { timeout: 5_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'tsugimori-codex-input-'));
    const log = join(root, 'input.jsonl');
    const agent = new CodexAgent(
      {
        inspect: noInspection,
        spawn: (_command, _args, options) =>
          spawn(
            process.execPath,
            ['--input-type=module', '--eval', fakeServer],
            { ...options, env: { ...options.env, TEST_CODEX_INPUT_LOG: log } },
          ),
      },
      'codex',
    );
    t.after(async () => {
      await agent.stop();
      await rm(root, { recursive: true, force: true });
    });
    await collect(
      agent.run(
        {
          ...request('Tokyo?'),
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
    const logged = (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map((entry) => JSON.parse(entry) as { text: string });
    assert.deepEqual(
      logged.map(({ text }) => text),
      [
        '{"source":"message","trust":"member","id":"7","at":1796811330999,"from":["member","Ada"],"replyTo":{"id":"6","from":["owner","Owner"],"text":"hi"},"content":"Tokyo?"}',
      ],
    );
  },
);
