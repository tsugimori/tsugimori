import type {
  AgentRequest,
  ChatRef,
  ContextBlock,
  OutboundMessage,
  PlatformAdapter,
} from '@tsugimori/plugin-sdk';

import {
  HostProgramMissing,
  isStableInstruction,
  renderContextLine,
  renderMarkdown,
  SendFailure,
} from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay, setImmediate } from 'node:timers/promises';

import type { WebImageNetwork } from '../src/web-image.ts';

import { LocalSandbox } from '../../../plugins/exec-local-sandbox/src/index.ts';
import { LineApi } from '../../../plugins/platform-line/src/api.ts';
import { LineAdapter } from '../../../plugins/platform-line/src/index.ts';
import { mapEvent } from '../../../plugins/platform-line/src/updates.ts';
import { telegramAttachments } from '../../../plugins/platform-telegram/src/inbound-media.ts';
import { TelegramAdapter } from '../../../plugins/platform-telegram/src/index.ts';
import { mapUpdate } from '../../../plugins/platform-telegram/src/updates.ts';
import { connectWebSocket } from '../../egress/test/fixtures/public-web.ts';
import { decideTrigger, shouldTrigger } from '../src/index.ts';
import { OutboundRate } from '../src/outbound-rate.ts';
import { noActionsSummary } from '../src/rerun-summary.ts';
import { systemMessages } from '../src/system-messages.ts';
import { getAttachment } from './fixtures/gateway-helpers.ts';
import {
  adapterId,
  chat,
  createPlatform,
  fixture,
  inbound,
  staticStickerPng,
  testRerunSummary,
  until,
} from './fixtures/gateway.ts';

/** Give a fake adapter the sticker hooks and capability the LINE adapter declares. */
function useLineStickers(platform: PlatformAdapter) {
  platform.capabilities.stickerDownloadById = true;
  platform.publicStickerId = LineAdapter.prototype.publicStickerId;
}

/** Give a fake adapter the sticker set hooks the Telegram adapter declares. */
function useTelegramStickers(platform: PlatformAdapter) {
  platform.stickerSetName = TelegramAdapter.prototype.stickerSetName;
  platform.publicStickerId = TelegramAdapter.prototype.publicStickerId;
}

test('trigger decisions use native owner status, allowlist, mentions and bot replies', () => {
  const dm = inbound('m', 'hello');
  const group = { ...dm, chatKind: 'group' as const };
  assert.equal(shouldTrigger(dm, true, false), true);
  assert.equal(shouldTrigger(dm, false, false), false);
  assert.equal(shouldTrigger(group, true, true), false);
  assert.equal(
    shouldTrigger({ ...group, mentionsBot: true }, true, false),
    true,
  );
  assert.equal(
    shouldTrigger({ ...group, mentionsBot: true }, false, false),
    false,
  );
  assert.equal(
    shouldTrigger({ ...group, mentionsBot: true }, false, true),
    true,
  );
  assert.equal(
    shouldTrigger({ ...group, repliesToBot: true }, false, true),
    true,
  );
  assert.equal(
    shouldTrigger({ ...group, repliesToBot: true }, true, false),
    false,
  );
});

test(
  'routes messages, reloads agent attachment in place, and resumes only the current model',
  { timeout: 5_000 },
  async (t) => {
    const requests: AgentRequest[] = [];
    const f = await fixture(
      t,
      async function* (request) {
        requests.push(request);
        yield await Promise.resolve({ type: 'text.delta', text: 'Re' });
        yield { type: 'text.delta', text: 'ply' };
        yield { type: 'sessionId', sessionId: `native-${request.model}` };
      },
      false,
    );

    await f.platform.emit(
      inbound('ignored', 'group history', {
        chatKind: 'group',
        userId: 'member',
      }),
    );
    assert.equal(f.store.getMessage(chat, 'ignored')?.text, 'group history');
    assert.equal(f.platform.sent.length, 0);
    await f.platform.emit(inbound('zero', 'hello'));
    await f.gateway.idle();
    assert.equal(f.platform.sent.at(-1)?.text, 'No agent is attached.');

    await f.reconfigure(true);
    await until(t, () => f.agentStarts === 1);
    await f.platform.emit(inbound('first', 'first request'));
    await f.gateway.idle();
    assert.equal(f.platform.sent.at(-1)?.text, 'Reply');
    assert.equal(f.platform.sent.at(-1)?.replyTo, 'first');
    assert.deepEqual(f.store.getMessage(chat, 'bot-2')?.raw, {
      delivered: true,
    });
    assert.equal(requests[0]?.resumeSessionId, undefined);
    assert.ok(
      requests[0]?.context.some((block) => block.content === 'group history'),
    );

    await f.platform.emit(inbound('second', 'second request'));
    await f.gateway.idle();
    assert.equal(requests[1]?.resumeSessionId, 'native-first');
    assert.deepEqual(
      requests[1]?.context
        .filter((block) => block.source !== 'system')
        .map((block) => block.content),
      ['second request'],
    );

    await f.platform.emit(inbound('model', '/model changed'));
    await f.platform.emit(inbound('third', 'new model'));
    await f.gateway.idle();
    assert.equal(requests[2]?.model, 'changed');
    assert.equal(requests[2]?.resumeSessionId, undefined);
    await f.platform.emit(inbound('reset', '/model first'));
    await f.platform.emit(inbound('fourth', 'old model again'));
    await f.gateway.idle();
    assert.equal(requests[3]?.model, 'first');
    assert.equal(requests[3]?.resumeSessionId, undefined);

    await writeFile(f.path, '{"agents":[{"id":"test","kind":"missing"}]}');
    await until(t, () =>
      f.logs.some((entry) => entry.event === 'config.reload_failed'),
    );
    await f.platform.emit(inbound('still-live', 'keep old'));
    await f.gateway.idle();
    assert.equal(requests.length, 5);
    assert.equal(f.agentStops, 0);
    await f.configure(false);
    await until(t, () => f.agentStops === 1);
    await f.platform.emit(inbound('detached', 'test detach'));
    await f.gateway.idle();
    assert.equal(f.platform.sent.at(-1)?.text, 'No agent is attached.');
    assert.equal(f.platform.starts, 1);
    assert.equal(requests.length, 5);
    assert.ok(f.trace.recent.some((span) => span.name === 'agent.first_text'));
    assert.ok(f.trace.recent.some((span) => span.name === 'outbound.send'));
  },
);

test(
  'deletion aborts the running agent and suppresses its eventual answer',
  { timeout: 5_000 },
  async (t) => {
    const entered = Promise.withResolvers<AbortSignal>();
    const f = await fixture(t, async function* ({ signal }) {
      entered.resolve(signal);
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      yield { type: 'text.final', text: 'late answer' };
    });
    await f.platform.emit(inbound('source', 'to be deleted'));
    const signal = await entered.promise;
    await f.platform.emit({
      type: 'delete',
      chatId: chat.chatId,
      messageId: 'source',
    });
    await f.gateway.idle();
    assert.equal(signal.aborted, true);
    assert.equal(f.store.getMessage(chat, 'source')?.deleted, true);
    assert.deepEqual(f.platform.sent, []);
    assert.equal(
      f.trace.recent.find(({ name }) => name === 'agent.run')?.attrs.outcome,
      'aborted',
    );
  },
);

test(
  'a running task gets reply-chain supplements and unrelated turns wait',
  { timeout: 5_000 },
  async (t) => {
    const entered = Promise.withResolvers<void>();
    const wait = Promise.withResolvers<void>();
    t.after(() => wait.resolve());
    const inputs: string[][] = [];
    const seen: string[] = [];
    const f = await fixture(t, async function* (request, io) {
      inputs.push(
        request.context
          .filter((block) => block.source === 'message')
          .map((block) => block.content),
      );
      if (inputs.length === 1) {
        entered.resolve();
        for await (const message of io.supplements) {
          seen.push(message.text);
          if (seen.length === 2) break;
        }
        await wait.promise;
      }
      yield { type: 'text.final', text: 'answer' };
      yield { type: 'sessionId', sessionId: 'native' };
    });

    await f.platform.emit(inbound('source', 'original'));
    await entered.promise;
    f.store.setParallelLimit(chat, 1);
    await f.platform.emit(inbound('queued', 'unrelated'));
    await f.platform.emit(
      inbound('one', 'first supplement', { replyTo: { id: 'source' } }),
    );
    await f.platform.emit(
      inbound('two', 'second supplement', { replyTo: { id: 'one' } }),
    );
    await until(t, () => seen.length === 2);
    assert.equal(inputs.length, 1);
    wait.resolve();
    await f.gateway.idle();
    assert.deepEqual(seen, ['first supplement', 'second supplement']);
    assert.deepEqual(inputs, [['original'], ['unrelated']]);
    assert.deepEqual(
      f.platform.sent.map((message) => message.replyTo),
      ['source', 'queued'],
    );
    await f.platform.emit(inbound('next', 'next turn'));
    await f.gateway.idle();
    assert.deepEqual(inputs.at(-1), ['next turn']);
  },
);

test(
  'running group task batches reference context and keeps the source principal',
  { timeout: 5_000 },
  async (t) => {
    const entered = Promise.withResolvers<void>();
    const batchReady = Promise.withResolvers<void>();
    const nextBatchReady = Promise.withResolvers<void>();
    const batches: (readonly ContextBlock[])[] = [];
    const principals: string[] = [];
    const f = await fixture(
      t,
      async function* (request, io) {
        assert.ok(io.contextSupplements);
        entered.resolve();
        await batchReady.promise;
        for await (const batch of io.contextSupplements(request.signal)) {
          batches.push(batch.blocks);
          batch.delivered();
          if (batches.length === 2) break;
          await nextBatchReady.promise;
        }
        await request.tools
          .find(({ name }) => name === 'scoped_tool')!
          .run({ id: 'reference' });
        yield { type: 'text.final', text: 'Weather for Tokyo' };
      },
      true,
      {
        acceptsSupplements: true,
        onScopedTool: (_, userId) => principals.push(userId),
      },
    );
    const group = { chatKind: 'supergroup' } as const;
    await f.platform.emit(inbound('allow', '/allowlist add', group));
    f.store.insertGrant({
      ...chat,
      id: 'group-context-grant',
      action: 'test.use',
      scope: { type: 'project', id: 'reference' },
      mode: 'always',
      grantedTo: 'asker',
      grantedBy: 'owner',
      createdAt: Date.now(),
      revokedAt: null,
      consumedAt: null,
    });
    await f.platform.emit(
      inbound('source', 'Weather tomorrow?', {
        ...group,
        userId: 'asker',
        mentionsBot: true,
      }),
    );
    await entered.promise;
    await f.platform.emit(
      inbound('tokyo', 'Tokyo', { ...group, userId: 'asker', at: 123 }),
    );
    await f.platform.emit(
      inbound('time', 'Afternoon', {
        ...group,
        userId: 'member',
        userDisplay: 'Another member',
      }),
    );
    await f.platform.emit(
      inbound('units', 'Celsius', { ...group, replyTo: { id: 'source' } }),
    );
    await f.platform.emit(
      inbound('time', 'Edited', { ...group, userId: 'member', edited: true }),
    );
    assert.equal(f.platform.sent.length, 1);
    batchReady.resolve();
    await until(t, () => batches.length === 1);
    await f.platform.emit(
      inbound('time', 'Edited again', {
        ...group,
        userId: 'member',
        edited: true,
      }),
    );
    await f.platform.emit(
      inbound('units', '/incognito Private edit', { ...group, edited: true }),
    );
    await f.platform.emit(
      inbound('later', 'Local time', { ...group, userId: 'member' }),
    );
    nextBatchReady.resolve();
    await f.gateway.idle();

    assert.deepEqual(
      batches.map((blocks) =>
        blocks.map(({ source, trust }) => [source, trust]),
      ),
      [
        [
          ['system', 'trusted'],
          ['message', 'member'],
          ['message', 'member'],
          ['message', 'owner'],
          ['message', 'member'],
        ],
        [
          ['system', 'trusted'],
          ['message', 'member'],
          ['message', 'member'],
        ],
      ],
    );
    const [header, tokyo, time, units, edit] = batches[0]!;
    assert.match(header!.content, /Do not reply to them separately/);
    assert.match(header!.content, /replaces the earlier text/);
    assert.equal(tokyo!.content, 'Tokyo');
    assert.equal(tokyo!.message?.id, 'tokyo');
    assert.equal(tokyo!.message?.at, 123);
    assert.equal(time!.content, 'Afternoon');
    assert.deepEqual(time!.message?.from, ['member', 'Another member']);
    assert.equal(units!.message?.replyTo?.id, 'source');
    assert.equal(edit!.message?.id, 'time');
    assert.equal(edit!.content, 'Edited');
    const [nextHeader, nextEdit, later] = batches[1]!;
    assert.match(nextHeader!.content, /replaces the earlier text/);
    assert.equal(nextEdit!.message?.id, 'time');
    assert.equal(nextEdit!.content, 'Edited again');
    assert.equal(later!.message?.id, 'later');
    assert.deepEqual(principals, ['asker']);
    assert.equal(f.platform.sent.at(-1)?.text, 'Weather for Tokyo');
    const [task] = f.store.listChatTasks(chat);
    assert.deepEqual(
      f.store
        .getTaskExecution(task!.id)
        ?.supplements.map(({ messageId, contextOnly }) => [
          messageId,
          contextOnly,
        ]),
      [
        ['tokyo', true],
        ['time', true],
        ['units', true],
        ['time', true],
        ['time', true],
        ['later', true],
      ],
    );
  },
);

for (const chatKind of ['group', 'dm'] as const) {
  test(
    `a source edit reaches the active ${chatKind} task as context`,
    { timeout: 5_000 },
    async (t) => {
      const entered = Promise.withResolvers<void>();
      const batches: (readonly ContextBlock[])[] = [];
      const f = await fixture(
        t,
        async function* (request, io) {
          assert.equal(request.context.at(-1)?.content, 'Weather today?');
          assert.ok(io.contextSupplements);
          yield { type: 'tool.started', callId: 'weather', name: 'weather' };
          entered.resolve();
          for await (const batch of io.contextSupplements(request.signal)) {
            batches.push(batch.blocks);
            batch.delivered();
            break;
          }
          yield {
            type: 'tool.finished',
            callId: 'weather',
            name: 'weather',
            status: 'ok',
          };
          yield { type: 'text.final', text: 'Weather tomorrow' };
        },
        true,
        { acceptsSupplements: true },
      );
      const source = { chatKind, mentionsBot: true, at: 123 };
      await f.platform.emit(inbound('source', 'Weather today?', source));
      await entered.promise;
      await f.platform.emit(
        inbound('source', 'Weather tomorrow?', { ...source, edited: true }),
      );
      await f.gateway.idle();

      assert.equal(batches.length, 1);
      const [header, edit] = batches[0]!;
      assert.equal(batches[0]!.length, 2);
      assert.equal(header?.trust, 'trusted');
      assert.match(header!.content, /replaces the earlier text/);
      assert.deepEqual(
        [
          edit?.source,
          edit?.trust,
          edit?.message?.id,
          edit?.message?.at,
          edit?.content,
        ],
        ['message', 'owner', 'source', 123, 'Weather tomorrow?'],
      );
      assert.deepEqual(
        f.platform.sent.map(({ text, replyTo }) => [text, replyTo]),
        [['Weather tomorrow', 'source']],
      );
      const tasks = f.store.listChatTasks(chat);
      assert.equal(tasks.length, 1);
      assert.deepEqual(
        f.store
          .getTaskExecution(tasks[0]!.id)
          ?.supplements.map(({ messageId, contextOnly }) => [
            messageId,
            contextOnly,
          ]),
        [['source', true]],
      );
      const decision = f.trace.recent
        .filter(({ name }) => name === 'trigger.decided')
        .at(-1);
      assert.equal(decision?.attrs.reason, 'duplicate');
      assert.equal(decision?.attrs.triggered, false);
    },
  );
}

for (const agentKind of ['claude-sdk', 'codex'] as const) {
  test(
    `a plain-text source edit aborts a ${agentKind}-like turn and reruns without its session`,
    { timeout: 8_000 },
    async (t) => {
      const started = Promise.withResolvers<void>();
      const requests: AgentRequest[] = [];
      const cleanup: string[] = [];
      const f = await fixture(
        t,
        async function* (request, io) {
          requests.push(request);
          if (requests.length === 1) {
            yield { type: 'sessionId', sessionId: 'native' };
            yield { type: 'text.delta', text: 'Stale partial answer' };
            if (agentKind === 'codex') io.contextFinished?.();
            const interrupted = Promise.withResolvers<void>();
            request.signal.addEventListener(
              'abort',
              () => interrupted.resolve(),
              {
                once: true,
              },
            );
            started.resolve();
            try {
              await interrupted.promise;
            } finally {
              if (agentKind === 'codex') await setImmediate();
              cleanup.push(agentKind);
            }
            yield { type: 'text.final', text: 'Stale final answer' };
            return;
          }
          assert.deepEqual(cleanup, [agentKind]);
          // The chat had no session before the task, so the rerun starts one.
          assert.equal(request.resumeSessionId, undefined);
          assert.match(
            request.context.at(-3)!.content,
            /user edited their question/,
          );
          assert.equal(request.context.at(-2)!.content, noActionsSummary);
          assert.equal(request.context.at(-2)!.trust, 'untrusted');
          assert.equal(
            request.context.at(-1)?.content,
            'What time is it in New York?',
          );
          yield { type: 'text.final', text: 'Time in New York' };
        },
        true,
        { acceptsSupplements: true, agentKind, sourceEditDelayMs: 0 },
      );
      const group = { chatKind: 'group', mentionsBot: true } as const;
      await f.platform.emit(
        inbound('source', 'What time is it in Osaka?', group),
      );
      await started.promise;
      await f.platform.emit(
        inbound('source', 'What time is it in New York?', {
          ...group,
          edited: true,
        }),
      );
      await f.gateway.idle();

      assert.equal(requests.length, 2);
      assert.deepEqual(
        f.platform.sent.map(({ text }) => text),
        ['Time in New York'],
      );
      const tasks = f.store.listChatTasks(chat);
      assert.equal(tasks.length, 1);
      assert.equal(tasks[0]?.status, 'sent');
      assert.equal(
        f.store.getTaskExecution(tasks[0]!.id)?.output,
        'Time in New York',
      );
      assert.deepEqual(
        f.store
          .getTaskEvents(tasks[0]!.id)
          .filter(({ kind }) => kind === 'rerun')
          .map(({ data }) => data),
        [
          {
            attempt: 1,
            reason: 'source_edited',
            summary: noActionsSummary,
          },
        ],
      );
    },
  );
}

for (const resumeAt of [true, false]) {
  test(
    `a source edit reruns from the session before the task ${resumeAt ? 'at its checkpoint' : 'or a new one without a checkpoint'} and carries the summary`,
    { timeout: 8_000 },
    async (t) => {
      const requests: AgentRequest[] = [];
      const summaryRequests: AgentRequest[] = [];
      const working = Promise.withResolvers<void>();
      const f = await fixture(
        t,
        async function* (request) {
          requests.push(request);
          if (requests.length === 1) {
            yield { type: 'sessionId', sessionId: 'before-task' };
            yield { type: 'checkpoint', checkpoint: 'cp-before' };
            yield { type: 'text.final', text: 'First answer' };
            return;
          }
          if (requests.length === 2) {
            assert.equal(request.resumeSessionId, 'before-task');
            assert.equal(request.resumeAt, undefined);
            yield { type: 'sessionId', sessionId: 'before-task' };
            yield {
              type: 'tool.started',
              callId: 'write',
              name: 'Write',
              args: { path: 'notes.md' },
            };
            yield {
              type: 'tool.finished',
              callId: 'write',
              name: 'Write',
              status: 'ok',
              result: 'written',
            };
            working.resolve();
            await new Promise<void>((resolve) =>
              request.signal.addEventListener('abort', () => resolve(), {
                once: true,
              }),
            );
            return;
          }
          if (resumeAt) {
            assert.equal(request.resumeSessionId, 'before-task');
            assert.equal(request.resumeAt, 'cp-before');
          } else {
            assert.equal(request.resumeSessionId, undefined);
            assert.equal(request.resumeAt, undefined);
          }
          assert.match(
            request.context.at(-3)!.content,
            /user edited their question[\s\S]*were not undone/,
          );
          assert.equal(request.context.at(-2)!.content, testRerunSummary);
          assert.equal(request.context.at(-2)!.trust, 'untrusted');
          assert.equal(request.context.at(-1)!.content, 'Edited question');
          yield { type: 'sessionId', sessionId: 'after-rerun' };
          yield { type: 'checkpoint', checkpoint: 'cp-after' };
          yield { type: 'text.final', text: 'Edited answer' };
        },
        true,
        {
          acceptsSupplements: true,
          sourceEditDelayMs: 0,
          supportsResumeAt: resumeAt,
          economyModel: () => 'economy',
          async *rerunSummary(request) {
            summaryRequests.push(request);
            yield { type: 'text.final', text: testRerunSummary };
          },
        },
      );
      const group = { chatKind: 'group', mentionsBot: true } as const;
      await f.platform.emit(inbound('first', 'First question', group));
      await f.gateway.idle();
      await f.platform.emit(inbound('source', 'Question', group));
      await working.promise;
      await f.platform.emit(
        inbound('source', 'Edited question', { ...group, edited: true }),
      );
      await f.gateway.idle();

      assert.equal(requests.length, 3);
      assert.deepEqual(
        f.platform.sent.map(({ text }) => text),
        ['First answer', 'Edited answer'],
      );
      // The summary reads the stopped attempt's tool call from the record.
      assert.equal(summaryRequests.length, 1);
      assert.equal(summaryRequests[0]!.purpose, 'rerun-summary');
      assert.equal(summaryRequests[0]!.model, 'economy');
      assert.match(
        summaryRequests[0]!.context.at(-1)!.content,
        /"name":"Write"[\s\S]*notes\.md/,
      );
      const task = f.store
        .listChatTasks(chat)
        .find(({ sourceMessageId }) => sourceMessageId === 'source')!;
      assert.deepEqual(
        f.store
          .getTaskEvents(task.id)
          .filter(({ kind }) => kind === 'rerun')
          .map(({ data }) => data),
        [
          {
            attempt: 1,
            reason: 'source_edited',
            summary: testRerunSummary,
            summaryModel: 'economy',
          },
        ],
      );
      const session = f.trace.recent.find(
        ({ name }) => name === 'task.rerun_session',
      )?.attrs;
      assert.equal(session?.attemptRanInSession, true);
      assert.equal(session?.mode, resumeAt ? 'resumed' : 'new');
      assert.equal(
        resumeAt ? session?.resumedAt : session?.reason,
        resumeAt ? 'cp-before' : 'rerun-without-checkpoint',
      );
      const refs = f.store.getTaskExecution(task.id)?.refs.session;
      assert.equal(refs?.sessionId, 'after-rerun');
      if (resumeAt) assert.equal(refs?.resumedAt, 'cp-before');
      const stored = f.store.getSession(chat, task.agentId!);
      assert.equal(stored?.sessionId, 'after-rerun');
      assert.equal(stored?.checkpoint, 'cp-after');
    },
  );
}

for (const boundary of ['outbound.before', 'outbound.sent'] as const) {
  test(
    `a source edit at ${boundary} respects the first delivery`,
    { timeout: 8_000 },
    async (t) => {
      const atBoundary = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const questions: string[] = [];
      const f = await fixture(
        t,
        async function* (request) {
          const question = request.context.find(
            ({ message }) => message?.id === 'source',
          )!.content;
          questions.push(question);
          yield { type: 'text.final', text: `Answer to ${question}` };
        },
        true,
        {
          sourceEditDelayMs: 0,
          plugins: [
            {
              name: 'hold-outbound',
              hooks: {
                [boundary]: {
                  mode: 'sync',
                  timeoutMs: 4_000,
                  async run({ message }: { message: OutboundMessage }) {
                    if (message.text !== 'Answer to Osaka') return;
                    atBoundary.resolve();
                    await resume.promise;
                  },
                },
              },
            },
          ],
        },
      );
      const group = { chatKind: 'group', mentionsBot: true } as const;
      await f.platform.emit(inbound('source', 'Osaka', group));
      await atBoundary.promise;
      const before = boundary === 'outbound.before';
      assert.equal(f.platform.sent.length, before ? 0 : 1);
      await f.platform.emit(
        inbound('source', 'New York', { ...group, edited: true }),
      );
      resume.resolve();
      await f.gateway.idle();

      assert.deepEqual(questions, before ? ['Osaka', 'New York'] : ['Osaka']);
      assert.deepEqual(
        f.platform.sent.map(({ text }) => text),
        [before ? 'Answer to New York' : 'Answer to Osaka'],
      );
    },
  );
}

test(
  'source edits debounce across aborts and stop after two reruns',
  { timeout: 10_000 },
  async (t) => {
    const starts = Array.from({ length: 3 }, () =>
      Promise.withResolvers<void>(),
    );
    const ends = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
    const questions: string[] = [];
    const f = await fixture(
      t,
      async function* (request, io) {
        const index = questions.length;
        questions.push(request.context.at(-1)!.content);
        io.contextFinished?.();
        request.signal.addEventListener('abort', () => ends[index]!.resolve(), {
          once: true,
        });
        starts[index]!.resolve();
        await ends[index]!.promise;
        yield { type: 'text.final', text: `Answer to ${questions[index]}` };
      },
      true,
      // The first two edits arrive a few event-loop turns apart, well inside the delay.
      { acceptsSupplements: true, sourceEditDelayMs: 300 },
    );
    const group = { chatKind: 'group', mentionsBot: true } as const;
    const edit = (text: string) =>
      f.platform.emit(inbound('source', text, { ...group, edited: true }));
    await f.platform.emit(inbound('source', 'Original', group));
    await starts[0]!.promise;
    await edit('First edit');
    ends[0]!.resolve();
    await setImmediate();
    await edit('Second edit');
    await starts[1]!.promise;
    await edit('Third edit');
    await starts[2]!.promise;
    await edit('Fourth edit');
    ends[2]!.resolve();
    await f.gateway.idle();

    assert.deepEqual(questions, ['Original', 'Second edit', 'Third edit']);
    assert.deepEqual(
      f.platform.sent.map(({ text }) => text),
      ['Answer to Third edit'],
    );
    const [task] = f.store.listChatTasks(chat);
    assert.deepEqual(
      f.store
        .getTaskEvents(task!.id)
        .filter(({ kind }) => kind === 'rerun')
        .map(({ data }) => data),
      [
        { attempt: 1, reason: 'source_edited', summary: noActionsSummary },
        { attempt: 2, reason: 'source_edited', summary: noActionsSummary },
      ],
    );
  },
);

test(
  'rerunning an edited source cancels its pending approval',
  { timeout: 8_000 },
  async (t) => {
    const f = await fixture(
      t,
      async function* (request) {
        if (request.context.at(-1)?.content === 'Use the tool') {
          await request.tools
            .find(({ name }) => name === 'scoped_tool')!
            .run({ id: 'obsolete' });
          return;
        }
        yield { type: 'text.final', text: 'Edited answer' };
      },
      true,
      { acceptsSupplements: true, sourceEditDelayMs: 0 },
    );
    const group = { chatKind: 'group', mentionsBot: true } as const;
    await f.platform.emit(inbound('source', 'Use the tool', group));
    await until(t, () => f.platform.sent.some(({ approval }) => approval));
    const [approval] = f.store.listPendingApprovals(chat);
    assert.ok(approval);
    await f.platform.emit(
      inbound('source', 'Answer without tools', { ...group, edited: true }),
    );
    await f.gateway.idle();

    assert.equal(f.store.getApproval(approval.id)?.status, 'cancelled');
    assert.deepEqual(
      f.platform.sent
        .filter(({ approval }) => !approval)
        .map(({ text }) => text),
      ['Edited answer'],
    );
  },
);

test(
  'a source edit after final reruns with the delivered and pending follow-ups in order',
  { timeout: 5_000 },
  async (t) => {
    let now = 10_000;
    const working = Promise.withResolvers<void>();
    const read = Promise.withResolvers<void>();
    const delivered = Promise.withResolvers<void>();
    const final = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const rerunStarted = Promise.withResolvers<void>();
    const readRerunContext = Promise.withResolvers<void>();
    let runs = 0;
    const f = await fixture(
      t,
      async function* (request, io) {
        runs++;
        if (runs === 2) {
          assert.match(
            request.context.at(-7)!.content,
            /user edited their question/,
          );
          // The stopped attempt's lookup stays in effect, so the rerun reads it.
          assert.equal(request.context.at(-6)?.content, testRerunSummary);
          assert.equal(
            request.context.at(-5)?.content,
            'Edited question after final',
          );
          assert.match(
            request.context.at(-4)!.content,
            /Do not reply to them separately/,
          );
          assert.deepEqual(
            request.context.slice(-3).map(({ content }) => content),
            [
              'Bot context during tools',
              'Addressed follow-up',
              'Pending at final',
            ],
          );
          // The stopped attempt's session is not resumed.
          assert.equal(request.resumeSessionId, undefined);
          assert.ok(io.contextSupplements);
          yield {
            type: 'tool.started',
            callId: 'rerun-lookup',
            name: 'lookup',
          };
          rerunStarted.resolve();
          await readRerunContext.promise;
          for await (const batch of io.contextSupplements(request.signal)) {
            assert.deepEqual(
              batch.blocks.slice(1).map(({ content }) => content),
              ['Before original deadline'],
            );
            batch.delivered();
            break;
          }
          yield {
            type: 'tool.finished',
            callId: 'rerun-lookup',
            name: 'lookup',
            status: 'ok',
          };
          yield { type: 'text.final', text: 'Edited answer' };
          return;
        }
        yield { type: 'sessionId', sessionId: 'native' };
        assert.ok(io.contextSupplements && io.contextFinished);
        const stream = io
          .contextSupplements(request.signal)
          [Symbol.asyncIterator]();
        yield { type: 'tool.started', callId: 'look-up', name: 'lookup' };
        working.resolve();
        await read.promise;
        const { done, value: first } = await stream.next();
        assert.ok(!done);
        assert.deepEqual(
          first.blocks.slice(1).map((block) => block.content),
          ['Bot context during tools', 'Edited question during tools'],
        );
        first.delivered();
        delivered.resolve();
        const pending = await stream.next();
        assert.ok(!pending.done);
        assert.equal(pending.value.blocks.at(-1)?.content, 'Pending at final');
        yield {
          type: 'tool.finished',
          callId: 'look-up',
          name: 'lookup',
          status: 'ok',
        };
        io.contextFinished();
        await stream.return?.();
        final.resolve();
        await finish.promise;
        yield { type: 'text.final', text: 'Answer' };
      },
      true,
      // The edit after final settles while the final answer is still held.
      { acceptsSupplements: true, now: () => now, sourceEditDelayMs: 300 },
    );
    const group = { chatKind: 'group' } as const;
    const source = { ...group, mentionsBot: true };
    await f.platform.emit(inbound('source', 'Question', source));
    await working.promise;
    await f.platform.emit(
      inbound('bot-work', 'Bot context during tools', {
        ...group,
        botMessage: true,
      }),
    );
    await f.platform.emit(
      inbound('source', 'Edited question during tools', {
        ...source,
        edited: true,
      }),
    );
    read.resolve();
    await delivered.promise;
    await f.platform.emit(
      inbound('addressed', 'Addressed follow-up', {
        ...source,
        replyTo: { id: 'source' },
      }),
    );
    await f.platform.emit(inbound('pending', 'Pending at final', group));
    await final.promise;
    assert.deepEqual(f.platform.sent, []);
    await f.platform.emit(
      inbound('late-human', 'Human note after final', group),
    );
    await f.platform.emit(
      inbound('late-bot', 'Bot note after final', {
        ...group,
        botMessage: true,
      }),
    );
    await f.platform.emit(
      inbound('source', 'Edited question after final', {
        ...source,
        edited: true,
      }),
    );
    finish.resolve();
    await rerunStarted.promise;
    now += 59_999;
    await f.platform.emit(
      inbound('before-deadline', 'Before original deadline', group),
    );
    now++;
    await f.platform.emit(
      inbound('at-deadline', 'At original deadline', group),
    );
    readRerunContext.resolve();
    await f.gateway.idle();

    assert.equal(runs, 2);
    assert.deepEqual(
      f.platform.sent.map(({ text }) => text),
      ['Edited answer'],
    );
    const tasks = f.store.listChatTasks(chat);
    assert.equal(tasks.length, 1);
    assert.deepEqual(
      f.store
        .getTaskExecution(tasks[0]!.id)
        ?.supplements.map(({ messageId, contextOnly }) => [
          messageId,
          contextOnly,
        ]),
      [
        ['bot-work', true],
        ['source', true],
        ['bot-work', true],
        ['addressed', true],
        ['pending', true],
        ['before-deadline', true],
      ],
    );
    assert.equal(
      f.store.getMessage(chat, 'source')?.text,
      'Edited question after final',
    );
  },
);

test(
  'an intermediate message is recorded immediately and keeps the task and supplement window open',
  { timeout: 5_000 },
  async (t) => {
    const sent = Promise.withResolvers<void>();
    const snapshot = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const batches: (readonly ContextBlock[])[] = [];
    let runs = 0;
    const f = await fixture(
      t,
      async function* (request, io) {
        runs++;
        assert.ok(io.contextSupplements);
        const send = request.tools.find(({ name }) => name === 'send.message')!;
        assert.deepEqual(await send.run({ text: 'First update' }), {
          messageId: 'bot-1',
          messageIds: ['bot-1'],
        });
        sent.resolve();
        for await (const batch of io.contextSupplements(request.signal)) {
          assert.equal(batch.blocks.at(-1)?.content, 'Earlier edit');
          snapshot.resolve();
          await proceed.promise;
          yield { type: 'tool.started', callId: 'lookup', name: 'lookup' };
          const current = batch.refresh?.();
          assert.ok(current);
          batches.push(current.blocks);
          current.delivered();
          break;
        }
        yield {
          type: 'tool.finished',
          callId: 'lookup',
          name: 'lookup',
          status: 'ok',
        };
        io.contextFinished?.();
        yield { type: 'text.final', text: 'Final answer' };
      },
      true,
      { acceptsSupplements: true, outboundPush: 'free' },
    );
    const source = { chatKind: 'group', mentionsBot: true } as const;
    await f.platform.emit(inbound('source', 'Question', source));
    await sent.promise;
    const task = f.store.listChatTasks(chat)[0]!;
    assert.equal(task.status, 'running');
    assert.equal(task.finishedAt, null);
    assert.equal(f.store.getMessage(chat, 'bot-1')?.text, 'First update');
    assert.equal(f.platform.sent[0]?.replyTo, 'source');
    await f.platform.emit(
      inbound('source', 'Earlier edit', { ...source, edited: true }),
    );
    await snapshot.promise;
    await f.platform.emit(
      inbound('detail', 'Additional detail', { chatKind: 'group' }),
    );
    await f.platform.emit(
      inbound('source', 'Edited question', { ...source, edited: true }),
    );
    proceed.resolve();
    await f.gateway.idle();
    await f.platform.emit(
      inbound('after', 'After delivery', { chatKind: 'group' }),
    );
    await f.gateway.idle();
    assert.equal(runs, 1);
    assert.match(
      batches[0]![0]!.content,
      /user edited the original question.*replaces it/,
    );
    assert.deepEqual(
      batches[0]?.slice(1).map(({ content }) => content),
      ['Additional detail', 'Edited question'],
    );
    assert.equal(f.store.getTask(task.id)?.status, 'sent');
    const admin = await f.gateway.admin.task(task.id);
    assert.deepEqual(
      admin?.events.flatMap((event) =>
        event.kind === 'delivery'
          ? [[event.data.messageId, event.data.text, event.data.intermediate]]
          : [],
      ),
      [
        ['bot-1', 'First update', true],
        ['bot-2', 'Final answer', undefined],
      ],
    );
    assert.deepEqual(admin?.outcome?.delivery?.parts, [
      { messageId: 'bot-1', ok: true },
      { messageId: 'bot-2', ok: true },
    ]);
    assert.deepEqual(
      admin?.supplements?.map(({ messageId }) => messageId),
      ['detail', 'source'],
    );
    assert.deepEqual(
      admin?.input
        ?.filter(({ message }) => message?.id === 'source')
        .map(({ content }) => content),
      ['Question', 'Edited question'],
    );
  },
);

test(
  'the latest source edit survives a full context budget while the first intermediate send is in flight',
  { timeout: 5_000 },
  async (t) => {
    const admitted = Promise.withResolvers<void>();
    const respond = Promise.withResolvers<void>();
    const batches: (readonly ContextBlock[])[] = [];
    let runs = 0;
    const f = await fixture(
      t,
      async function* (request, io) {
        runs++;
        await request.tools
          .find(({ name }) => name === 'send.message')!
          .run({ text: 'Working' });
        yield { type: 'tool.started', callId: 'lookup', name: 'lookup' };
        for await (const batch of io.contextSupplements!(request.signal)) {
          batches.push(batch.blocks);
          batch.delivered();
          break;
        }
        yield {
          type: 'tool.finished',
          callId: 'lookup',
          name: 'lookup',
          status: 'ok',
        };
        yield { type: 'text.final', text: 'Final answer' };
      },
      true,
      { acceptsSupplements: true, outboundPush: 'free' },
    );
    const { platform } = f.platform;
    const send = platform.send.bind(platform);
    platform.send = async (message, options) => {
      if (message.text === 'Working') {
        admitted.resolve();
        await respond.promise;
      }
      return send(message, options);
    };
    const group = { chatKind: 'group' } as const;
    const source = { ...group, mentionsBot: true };
    await f.platform.emit(inbound('source', 'Question', source));
    await admitted.promise;
    for (let i = 0; i < 20; i++)
      await f.platform.emit(inbound(`context-${i}`, 'Context', group));
    for (const text of ['Earlier edit', 'Latest edit'])
      await f.platform.emit(
        inbound('source', text, { ...source, edited: true }),
      );
    respond.resolve();
    await f.gateway.idle();
    assert.equal(runs, 1);
    assert.equal(batches[0]?.length, 22);
    assert.match(
      batches[0]![0]!.content,
      /user edited the original question.*replaces it/,
    );
    assert.deepEqual(
      batches[0]
        ?.filter(({ message }) => message?.id === 'source')
        .map(({ content }) => content),
      ['Latest edit'],
    );
    assert.deepEqual(
      f.platform.sent.map(({ text }) => text),
      ['Working', 'Final answer'],
    );
  },
);

for (const [outboundPush, ending, sent] of [
  ['free', 'silent', ['First', 'Second']],
  ['metered', 'final', ['First', 'Second', 'Final']],
  ['metered', 'silent', ['First', 'Second']],
  ['metered', 'blank', ['First', 'Second']],
  ['none', 'final', ['First', 'Second', 'Final']],
  ['metered', 'abort', []],
] as const) {
  test(
    `${outboundPush} send.message when the result is ${ending}`,
    { timeout: 5_000 },
    async (t) => {
      const queued = Promise.withResolvers<void>();
      const proceed = Promise.withResolvers<void>();
      const f = await fixture(
        t,
        async function* (request) {
          const send = request.tools.find(
            ({ name }) => name === 'send.message',
          )!;
          for (const text of ['First', 'Second']) {
            const result = await send.run({ text });
            if (outboundPush !== 'free')
              assert.deepEqual(result, { queued: true });
          }
          queued.resolve();
          await proceed.promise;
          yield {
            type: 'text.final',
            text:
              ending === 'silent'
                ? 'NO_REPLY: already answered'
                : ending === 'blank'
                  ? ' '
                  : 'Final',
          };
        },
        true,
        { outboundPush },
      );
      if (outboundPush !== 'free') {
        const { platform } = f.platform;
        const send = platform.send.bind(platform);
        platform.send = async (message, options) => {
          if (message.replyTo !== 'source') return send(message, options);
          assert.equal(options?.singleReply, true);
          assert.deepEqual(
            options.parts,
            sent.map((text) => ({ text })),
          );
          assert.equal(message.text, sent.join('\n\n'));
          const parts = [];
          for (const part of options.parts!) {
            assert.ok('text' in part);
            const { text } = part;
            const { messageId } = await send({ ...message, text });
            parts.push({
              messageId,
              metered: outboundPush === 'metered' ? (true as const) : undefined,
              text,
            });
          }
          return { messageId: parts[0]!.messageId, parts };
        };
      }
      await f.platform.emit(inbound('source', 'Question'));
      await queued.promise;
      assert.equal(f.platform.sent.length, outboundPush === 'free' ? 2 : 0);
      const task = f.store.listChatTasks(chat)[0]!;
      if (ending === 'abort') await f.platform.emit(inbound('stop', '/stop'));
      proceed.resolve();
      await f.gateway.idle();
      assert.deepEqual(
        f.platform.sent
          .filter(({ replyTo }) => replyTo === 'source')
          .map(({ text }) => text),
        sent,
      );
      const execution = await f.gateway.admin.task(task.id);
      assert.equal(
        execution?.task.status,
        ending === 'abort' ? 'cancelled' : 'sent',
      );
      assert.equal(
        execution?.outcome?.kind,
        ending === 'abort' ? 'cancelled' : 'delivered',
      );
      if (outboundPush === 'metered' && ending === 'final') {
        const delivery = execution?.events.find(
          (event) => event.kind === 'delivery',
        );
        assert.equal(delivery?.data.metered, true);
      }
    },
  );
}

test(
  'a source edit discards buffered text before a metered reply',
  { timeout: 5_000 },
  async (t) => {
    const queued = Promise.withResolvers<void>();
    let runs = 0;
    const f = await fixture(
      t,
      async function* (request, io) {
        if (++runs === 1) {
          await request.tools
            .find(({ name }) => name === 'send.message')!
            .run({ text: 'Stale buffer' });
          io.contextFinished?.();
          queued.resolve();
          await new Promise<void>((resolve) =>
            request.signal.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          );
          return;
        }
        assert.equal(request.context.at(-1)?.content, 'Edited question');
        yield { type: 'text.final', text: 'Fresh answer' };
      },
      true,
      {
        acceptsSupplements: true,
        outboundPush: 'metered',
        sourceEditDelayMs: 0,
      },
    );
    await f.platform.emit(inbound('source', 'Question'));
    await queued.promise;
    await f.platform.emit(
      inbound('source', 'Edited question', { edited: true }),
    );
    await f.gateway.idle();
    assert.equal(runs, 2);
    assert.deepEqual(
      f.platform.sent.map(({ text }) => text),
      ['Fresh answer'],
    );
  },
);

test(
  'send.progress sends once, coalesces edits and deletes after final delivery',
  { timeout: 5_000 },
  async (t) => {
    const edited = Promise.withResolvers<void>();
    const queued = Promise.withResolvers<void>();
    const calls: { at: number; id?: string; kind: string; text?: string }[] =
      [];
    const f = await fixture(t, async function* (request) {
      const progress = request.tools.find(
        ({ name }) => name === 'send.progress',
      )!;
      for (const text of [
        'Starting\nsearch',
        'Starting search',
        'Reading',
        'Finishing',
      ])
        assert.deepEqual(await progress.run({ text }), { queued: true });
      queued.resolve();
      await edited.promise;
      await progress.run({ text: 'Finishing' });
      yield { type: 'text.final', text: 'Answer' };
    });
    // The throttle grants a call and the adapter runs it in one turn of
    // microtasks, but a busy host can pause the process between the two, which
    // shortens the gap the adapter would measure on the real clock. Holding the
    // clock still until the turn ends lets the adapter record the time the
    // throttle granted, so the gaps below are the throttle's own spacing.
    const realNow = performance.now.bind(performance);
    let heldNow: number | undefined;
    t.mock.method(performance, 'now', () => {
      if (heldNow === undefined) {
        heldNow = realNow();
        process.nextTick(() => (heldNow = undefined));
      }
      return heldNow;
    });
    const { platform } = f.platform;
    platform.capabilities.outboundRate = {
      minIntervalMs: 25,
      editIntervalMs: 40,
    };
    const send = platform.send.bind(platform);
    platform.send = async (message, options) => {
      calls.push({ kind: 'send', text: message.text, at: performance.now() });
      // The edit interval starts once the message is shown, after all four
      // statuses, so they fall within it however slow the host is.
      if (message.text === 'Starting search') await queued.promise;
      return send(message, options);
    };
    platform.editMessage = async (target, { text }) => {
      assert.deepEqual(target, {
        chatId: 'room',
        messageId: 'bot-1',
        threadId: '17',
      });
      calls.push({ kind: 'edit', text, at: performance.now() });
      edited.resolve();
    };
    platform.deleteMessage = async ({ messageId }) => {
      calls.push({ kind: 'delete', id: messageId, at: performance.now() });
    };
    await f.platform.emit(inbound('source', 'Question', { threadId: '17' }));
    await f.gateway.idle();
    assert.deepEqual(
      calls.map(({ kind, text, id }) => [kind, text, id]),
      [
        ['send', 'Starting search', undefined],
        ['edit', 'Finishing', undefined],
        ['send', 'Answer', undefined],
        ['delete', undefined, 'bot-1'],
      ],
    );
    assert.ok(calls[1]!.at - calls[0]!.at >= 39);
    for (let i = 2; i < calls.length; i++)
      assert.ok(calls[i]!.at - calls[i - 1]!.at >= 24);
    const topic = { ...chat, chatId: 'room_17' };
    assert.equal(f.platform.sent[0]?.replyTo, 'source');
    assert.equal(f.store.getMessage(topic, 'bot-1'), undefined);
    const task = f.store.listChatTasks(topic)[0]!;
    const record = await f.gateway.admin.task(task.id);
    assert.deepEqual(
      record?.events
        .filter(({ kind }) => kind === 'progress')
        .map(({ data }) => data),
      [
        { messageId: 'bot-1', text: 'Starting search' },
        { messageId: 'bot-1', text: 'Finishing' },
      ],
    );
  },
);

test(
  'text written before tool calls becomes the progress message',
  { timeout: 5_000 },
  async (t) => {
    const calls: [string, string | undefined][] = [];
    const edited = Promise.withResolvers<void>();
    const f = await fixture(t, async function* () {
      yield { type: 'text.delta', text: 'Checking\nthe docs.' };
      yield { type: 'tool.started', callId: 'a', name: 'lookup' };
      yield {
        type: 'tool.finished',
        callId: 'a',
        name: 'lookup',
        status: 'ok',
      };
      yield { type: 'text.delta', text: 'x'.repeat(200) };
      yield {
        type: 'tool.finished',
        callId: 'b',
        name: 'lookup',
        status: 'ok',
      };
      await edited.promise;
      yield { type: 'text.final', text: 'Answer' };
    });
    const { platform } = f.platform;
    platform.capabilities.outboundRate = {
      minIntervalMs: 0,
      editIntervalMs: 0,
    };
    const send = platform.send.bind(platform);
    platform.send = (message, options) => {
      calls.push(['send', message.text]);
      return send(message, options);
    };
    platform.editMessage = async (_target, { text }) => {
      calls.push(['edit', text]);
      edited.resolve();
    };
    platform.deleteMessage = async ({ messageId }) => {
      calls.push(['delete', messageId]);
    };
    await f.platform.emit(inbound('source', 'Question'));
    await f.gateway.idle();
    assert.deepEqual(calls, [
      ['send', 'Checking the docs.'],
      ['edit', 'x'.repeat(159) + '…'],
      ['send', 'Answer'],
      ['delete', 'bot-1'],
    ]);
  },
);

test(
  'send.progress replaces commentary for the rest of the task',
  { timeout: 5_000 },
  async (t) => {
    const calls: [string, string | undefined][] = [];
    const f = await fixture(t, async function* (request) {
      const progress = request.tools.find(
        ({ name }) => name === 'send.progress',
      )!;
      yield { type: 'text.delta', text: 'Looking it up.' };
      yield { type: 'tool.started', callId: 'x', name: 'lookup' };
      yield {
        type: 'tool.finished',
        callId: 'x',
        name: 'lookup',
        status: 'ok',
      };
      yield { type: 'text.delta', text: 'Dropped for own status.' };
      await progress.run({ text: 'Own status' });
      yield { type: 'text.delta', text: 'More commentary.' };
      yield { type: 'tool.started', callId: 'b', name: 'lookup' };
      yield {
        type: 'tool.finished',
        callId: 'b',
        name: 'lookup',
        status: 'ok',
      };
      yield { type: 'text.final', text: 'Answer' };
    });
    const { platform } = f.platform;
    platform.capabilities.outboundRate = {
      minIntervalMs: 0,
      editIntervalMs: 0,
    };
    const send = platform.send.bind(platform);
    platform.send = (message, options) => {
      calls.push(['send', message.text]);
      return send(message, options);
    };
    platform.editMessage = async (_target, { text }) => {
      calls.push(['edit', text]);
    };
    platform.deleteMessage = async ({ messageId }) => {
      calls.push(['delete', messageId]);
    };
    await f.platform.emit(inbound('source', 'Question'));
    await f.gateway.idle();
    assert.deepEqual(calls, [
      ['send', 'Looking it up.'],
      ['edit', 'Own status'],
      ['send', 'Answer'],
      ['delete', 'bot-1'],
    ]);
  },
);

for (const ending of ['silent', 'error', 'abort', 'rerun'] as const) {
  test(
    `send.progress cleans up on ${ending}`,
    { timeout: 5_000 },
    async (t) => {
      const started = Promise.withResolvers<void>();
      const deleted: string[] = [];
      let runs = 0;
      const f = await fixture(
        t,
        async function* (request) {
          const progress = request.tools.find(
            ({ name }) => name === 'send.progress',
          )!;
          if (++runs === 2) {
            assert.deepEqual(await progress.run({ text: 'Another status' }), {
              skipped: true,
            });
            yield { type: 'text.final', text: 'Edited answer' };
            return;
          }
          await progress.run({ text: 'Working' });
          started.resolve();
          if (ending === 'error') throw new Error('Agent failed');
          if (ending === 'abort' || ending === 'rerun')
            await new Promise<void>((resolve) =>
              request.signal.addEventListener('abort', () => resolve(), {
                once: true,
              }),
            );
          yield { type: 'text.final', text: 'NO_REPLY: no answer' };
        },
        true,
        { acceptsSupplements: true, sourceEditDelayMs: 0 },
      );
      f.platform.platform.editMessage = async () =>
        assert.fail('unexpected edit');
      f.platform.platform.deleteMessage = async ({ messageId }) => {
        deleted.push(messageId);
      };
      await f.platform.emit(inbound('source', 'Question'));
      await started.promise;
      if (ending === 'abort') await f.platform.emit(inbound('stop', '/stop'));
      if (ending === 'rerun')
        await f.platform.emit(
          inbound('source', 'Edited question', { edited: true }),
        );
      await f.gateway.idle();
      assert.deepEqual(deleted, ['bot-1']);
      const task = f.store.listChatTasks(chat)[0]!;
      assert.equal(
        task.status,
        {
          silent: 'completed',
          error: 'failed',
          abort: 'cancelled',
          rerun: 'sent',
        }[ending],
      );
      assert.equal(f.store.getMessage(chat, 'bot-1'), undefined);
    },
  );
}

for (const ending of ['shutdown', 'reload'] as const) {
  test(
    `adapter session aborts before detach on ${ending} during a progress cooldown`,
    { timeout: 5_000 },
    async (t) => {
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      t.mock.method(AbortSignal, 'timeout', (ms: number) =>
        timeout(ms === 15_000 ? 2_000 : ms),
      );
      const throttled = Promise.withResolvers<void>();
      const stopping = Promise.withResolvers<void>();
      const finishStop = Promise.withResolvers<void>();
      const deleted: string[] = [];
      const f = await fixture(t, async function* (request) {
        const progress = request.tools.find(
          ({ name }) => name === 'send.progress',
        )!;
        await progress.run({ text: 'Working' });
        await progress.run({ text: 'Waiting' });
        await new Promise<void>((resolve) =>
          request.signal.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        );
      });
      const { platform, signal: session } = f.platform;
      platform.capabilities.outboundRate = {
        minIntervalMs: 0,
        editIntervalMs: 0,
      };
      platform.editMessage = async () => {
        throttled.resolve();
        throw Object.assign(new Error('Rate limited'), {
          retryAfterMs: 30_000,
        });
      };
      platform.deleteMessage = async ({ messageId }) => {
        deleted.push(messageId);
      };
      const stop = platform.stop.bind(platform);
      platform.stop = async () => {
        stopping.resolve();
        await finishStop.promise;
        await stop();
      };
      await f.platform.emit(inbound('source', 'Question'));
      await throttled.promise;
      const end =
        ending === 'shutdown'
          ? f.gateway.stop()
          : f
              .configure(true, { platform: false })
              .then(() => f.gateway.waitForPlatformDetach(platform.id));
      void end.catch(() => {});
      try {
        await stopping.promise;
        assert.equal(session?.aborted, true);
        await assert.rejects(
          f.platform.emit(inbound('quiesced', 'Old receiver')),
          { name: 'AbortError' },
        );
      } finally {
        finishStop.resolve();
      }
      await end;
      assert.deepEqual(deleted, []);
      assert.ok(
        f.logs.some(({ event }) => event === 'outbound.progress_delete_failed'),
      );
      assert.equal(f.store.getMessage(chat, 'quiesced'), undefined);
    },
  );
}

const mockGitCheck = {
  async runCommand(command: readonly string[]) {
    assert.deepEqual(command, ['git', '--version']);
    return { exitCode: 0, stdout: 'git version 2.0.0', stderr: '' };
  },
};

test(
  'progress deletion waits for cooldown off the task queue and gets a fresh request timeout',
  { timeout: 5_000 },
  async (t) => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const throttled = Promise.withResolvers<void>();
    const nextTask = Promise.withResolvers<void>();
    let calls = 0;
    let editAt = 0;
    let deleteAt = 0;
    const f = await fixture(
      t,
      async function* (request) {
        if (++calls === 1) {
          const progress = request.tools.find(
            ({ name }) => name === 'send.progress',
          )!;
          await progress.run({ text: 'Working' });
          await progress.run({ text: 'Waiting' });
          await throttled.promise;
        } else nextTask.resolve();
        yield { type: 'text.final', text: 'NO_REPLY: Finished' };
      },
      true,
      { setup: mockGitCheck },
    );
    t.mock.method(AbortSignal, 'timeout', (ms: number) =>
      timeout(ms === 10_000 ? 40 : ms),
    );
    const { platform } = f.platform;
    platform.capabilities.outboundRate = {
      minIntervalMs: 0,
      editIntervalMs: 0,
    };
    // The rate limit answers only once the next task's agent runs, so the
    // cooldown, and the deletion behind it, cannot end before that start:
    // a deletion on the task queue would hold the next task and time out.
    platform.editMessage = async () => {
      throttled.resolve();
      await nextTask.promise;
      editAt = performance.now();
      throw Object.assign(new Error('Rate limited'), { retryAfterMs: 150 });
    };
    platform.deleteMessage = async ({ messageId }, signal) => {
      assert.equal(messageId, 'bot-1');
      signal?.throwIfAborted();
      deleteAt = performance.now();
    };
    await f.platform.emit(inbound('source', 'Question'));
    // One task at a time, so a cleanup that held the queue would hold the next.
    f.store.setParallelLimit(chat, 1);
    await until(
      t,
      () => f.store.listChatTasks(chat)[0]?.status === 'completed',
    );
    await f.platform.emit(inbound('next', 'Next question'));
    await nextTask.promise;
    assert.equal(deleteAt, 0);
    await f.gateway.idle();
    assert.ok(deleteAt - editAt >= 149);
  },
);

test(
  'stopping a task retains the late receipt of its admitted progress send for deletion',
  { timeout: 5_000 },
  async (t) => {
    const admitted = Promise.withResolvers<AbortSignal>();
    const respond = Promise.withResolvers<void>();
    const deleted: string[] = [];
    const f = await fixture(t, async function* (request) {
      assert.deepEqual(
        await request.tools
          .find(({ name }) => name === 'send.progress')!
          .run({ text: 'Working' }),
        { queued: true },
      );
      request.signal.throwIfAborted();
      await new Promise<void>((resolve) =>
        request.signal.addEventListener('abort', () => resolve(), {
          once: true,
        }),
      );
    });
    const { platform } = f.platform;
    const send = platform.send.bind(platform);
    platform.send = async (message, options) => {
      if (message.text === 'Working') {
        admitted.resolve(options!.signal!);
        await respond.promise;
        options?.signal?.throwIfAborted();
      }
      return send(message, options);
    };
    platform.editMessage = async () => {};
    platform.deleteMessage = async ({ messageId }) => {
      deleted.push(messageId);
    };
    await f.platform.emit(inbound('source', 'Question'));
    const active = await admitted.promise;
    await f.platform.emit(inbound('stop', '/stop'));
    assert.equal(f.store.listChatTasks(chat)[0]?.status, 'cancelled');
    assert.equal(active.aborted, false);
    respond.resolve();
    await f.gateway.idle();
    assert.deepEqual(deleted, [
      f.platform.sent.find(({ text }) => text === 'Working')?.messageId,
    ]);
  },
);

test(
  'the outbound limiter releases a stalled adapter call at the hard cap',
  { timeout: 5_000 },
  async (t) => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const hardLimit = new AbortController();
    t.mock.method(AbortSignal, 'timeout', (ms: number) =>
      ms === 60_000 ? hardLimit.signal : timeout(ms),
    );
    const rate = new OutboundRate();
    const { platform } = createPlatform();
    const admitted = Promise.withResolvers<AbortSignal>();
    const native = Promise.withResolvers<string>();
    const late = Promise.withResolvers<PromiseSettledResult<string>>();
    const stalled = rate.run(
      platform,
      'room',
      new AbortController().signal,
      (signal) => {
        admitted.resolve(signal);
        return native.promise;
      },
      { timeoutMs: 20, onLateResult: late.resolve },
    );
    const active = await admitted.promise;
    const next = rate.run(
      platform,
      'room',
      new AbortController().signal,
      async () => 'sent',
    );
    await Promise.all([
      assert.rejects(stalled, { name: 'TimeoutError' }),
      delay(30),
    ]);
    assert.equal(active.aborted, true);
    assert.equal(await Promise.race([next, delay(20, 'waiting')]), 'waiting');
    hardLimit.abort();
    assert.equal(await next, 'sent');
    native.resolve('late receipt');
    assert.deepEqual(await late.promise, {
      status: 'fulfilled',
      value: 'late receipt',
    });
  },
);

test(
  'a timed-out intermediate send keeps its place until its late receipt is recorded',
  { timeout: 5_000 },
  async (t) => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const deadline = new AbortController();
    const admitted = Promise.withResolvers<void>();
    const callerReturned = Promise.withResolvers<void>();
    const respond = Promise.withResolvers<void>();
    const f = await fixture(
      t,
      async function* (request) {
        const send = request.tools.find(({ name }) => name === 'send.message')!;
        await assert.rejects(send.run({ text: 'Slow update' }));
        callerReturned.resolve();
        yield { type: 'text.final', text: 'Final' };
      },
      true,
      { outboundPush: 'free', setup: mockGitCheck },
    );
    t.mock.method(AbortSignal, 'timeout', (ms: number) =>
      ms === 10_000 ? deadline.signal : timeout(ms),
    );
    const { platform } = f.platform;
    const send = platform.send.bind(platform);
    platform.send = async (message, options) => {
      if (message.text === 'Slow update') {
        admitted.resolve();
        await respond.promise;
        assert.equal(options?.signal?.aborted, true);
      } else if (message.text === 'Final') {
        assert.equal(f.store.getMessage(chat, 'bot-1')?.text, 'Slow update');
      }
      return send(message, options);
    };
    await f.platform.emit(inbound('source', 'Question'));
    await admitted.promise;
    deadline.abort(new DOMException('The operation timed out', 'TimeoutError'));
    await callerReturned.promise;
    await delay(20);
    assert.deepEqual(f.platform.sent, []);
    respond.resolve();
    await f.gateway.idle();
    assert.deepEqual(
      f.platform.sent.map(({ text }) => text),
      ['Slow update', 'Final'],
    );
    const task = f.store.listChatTasks(chat)[0]!;
    assert.equal(task.status, 'sent');
    const record = await f.gateway.admin.task(task.id);
    assert.deepEqual(
      record?.events.flatMap((event) =>
        event.kind === 'delivery' ? [event.data.messageId] : [],
      ),
      ['bot-1', 'bot-2'],
    );
  },
);

test(
  'a partial receipt after the final send deadline is added to history and the finished task',
  { timeout: 5_000 },
  async (t) => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, 'timeout', (ms: number) =>
      timeout(ms === 30_000 ? 50 : ms),
    );
    const respond = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const f = await fixture(t, async function* () {
      yield { type: 'text.final', text: 'First and second chunks' };
    });
    const { platform } = f.platform;
    platform.send = async (_message, options) => {
      const signal = options!.signal!;
      await new Promise<void>((resolve) =>
        signal.addEventListener(
          'abort',
          () => {
            aborted.resolve();
            resolve();
          },
          { once: true },
        ),
      );
      await respond.promise;
      throw new SendFailure(
        {
          deliveryUnknown: true,
          parts: [{ messageId: 'first', text: 'First chunk' }],
        },
        signal.reason,
      );
    };
    await f.platform.emit(inbound('source', 'Question'));
    await aborted.promise;
    await f.gateway.idle();
    const task = f.store.listChatTasks(chat)[0]!;
    assert.equal(task.status, 'delivery-unknown');
    assert.ok(f.store.getTaskExecution(task.id));
    respond.resolve();
    await until(t, () => f.store.getMessage(chat, 'first') !== undefined);
    assert.equal(f.store.getMessage(chat, 'first')?.text, 'First chunk');
    assert.equal(f.store.getTask(task.id)?.status, 'delivery-unknown');
    const record = await f.gateway.admin.task(task.id);
    assert.deepEqual(
      record?.events.flatMap((event) =>
        event.kind === 'delivery' ? [event.data.messageId] : [],
      ),
      ['first'],
    );
  },
);

for (const unavailable of ['edit', 'delete', 'metered'] as const) {
  test(`send.progress is omitted with ${unavailable} unavailable`, async (t) => {
    const seen: string[] = [];
    const f = await fixture(
      t,
      async function* (request) {
        seen.push(...request.tools.map(({ name }) => name));
        yield { type: 'text.final', text: 'Answer' };
      },
      true,
      { outboundPush: unavailable === 'metered' ? 'metered' : 'free' },
    );
    if (unavailable !== 'edit')
      f.platform.platform.editMessage = async () => {};
    if (unavailable !== 'delete')
      f.platform.platform.deleteMessage = async () => {};
    await f.platform.emit(inbound('source', 'Question'));
    await f.gateway.idle();
    assert.ok(seen.includes('send.message'));
    assert.ok(!seen.includes('send.progress'));
  });
}

test(
  'task sends honor progress backoff and retry a definitively rejected final reply',
  { timeout: 5_000 },
  async (t) => {
    const throttled = Promise.withResolvers<void>();
    const timestamps = new Map<string, number>();
    const f = await fixture(t, async function* (request) {
      const progress = request.tools.find(
        ({ name }) => name === 'send.progress',
      )!;
      const send = request.tools.find(({ name }) => name === 'send.message')!;
      await progress.run({ text: 'Working' });
      await progress.run({ text: 'Waiting' });
      await throttled.promise;
      await send.run({ text: 'Intermediate' });
      yield { type: 'text.final', text: 'Final' };
    });
    const { platform } = f.platform;
    platform.capabilities.outboundRate = {
      minIntervalMs: 0,
      editIntervalMs: 0,
    };
    platform.editMessage = async () => {
      timestamps.set('edit', performance.now());
      throttled.resolve();
      throw Object.assign(new Error('Rate limited'), { retryAfterMs: 45 });
    };
    platform.deleteMessage = async () => {};
    const send = platform.send.bind(platform);
    platform.send = async (message, options) => {
      if (message.text === 'Final' && !timestamps.has('first final')) {
        timestamps.set('first final', performance.now());
        throw new SendFailure(
          { parts: [], deliveryUnknown: false, retryAfterMs: 45 },
          new Error('Rate limited'),
        );
      }
      timestamps.set(message.text, performance.now());
      return send(message, options);
    };
    await f.platform.emit(inbound('source', 'Question'));
    await f.gateway.idle();
    assert.deepEqual(
      f.platform.sent.map(({ text }) => text),
      ['Working', 'Intermediate', 'Final'],
    );
    assert.ok(timestamps.get('Intermediate')! - timestamps.get('edit')! >= 44);
    assert.ok(timestamps.get('Final')! - timestamps.get('first final')! >= 44);
    assert.equal(f.store.listChatTasks(chat)[0]?.status, 'sent');
  },
);

for (const cutoff of ['final', 'time'] as const) {
  test(
    `group context ends at the ${cutoff} cutoff and excludes unrelated messages`,
    { timeout: 5_000 },
    async (t) => {
      let now = 10_000;
      const entered = Promise.withResolvers<void>();
      const progressed = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const batches: (readonly ContextBlock[])[] = [];
      const f = await fixture(
        t,
        async function* (request, io) {
          if (request.context.at(-1)?.content !== 'Question') return;
          assert.ok(io.contextSupplements);
          await request.tools
            .find(({ name }) => name === 'send.reaction')!
            .run({ emoji: '👍' });
          entered.resolve();
          for await (const batch of io.contextSupplements(request.signal)) {
            batches.push(batch.blocks);
            batch.delivered();
            break;
          }
          if (cutoff === 'final') {
            await request.tools
              .find(({ name }) => name === 'send.sticker')!
              .run({ fileId: 'progress' });
            io.contextFinished?.();
          }
          progressed.resolve();
          await finish.promise;
          yield { type: 'text.final', text: 'Answer' };
        },
        true,
        { acceptsSupplements: true, now: () => now },
      );
      f.platform.platform.capabilities.reactions = true;
      f.platform.platform.sendReaction = async () => {};
      f.platform.platform.capabilities.stickers = true;
      f.platform.platform.sendSticker = async () => ({ messageId: 'progress' });

      const group = { chatKind: 'group' } as const;
      await f.platform.emit(inbound('private', '/incognito Private', group));
      await f.gateway.idle();
      await f.platform.emit(inbound('earlier', 'Unrelated history', group));
      await f.platform.emit(
        inbound('source', 'Question', { ...group, mentionsBot: true }),
      );
      await entered.promise;
      await f.platform.emit(
        inbound('earlier', 'Unrelated history edit', {
          ...group,
          edited: true,
        }),
      );
      await f.platform.emit(
        inbound('private', 'Private root edit', { ...group, edited: true }),
      );
      await f.platform.emit(
        inbound('unallowed', 'From non-owner', {
          ...group,
          userId: 'stranger',
        }),
      );
      await f.platform.emit(
        inbound('elsewhere', 'Addressed elsewhere', {
          ...group,
          addressedToOther: true,
        }),
      );
      await f.platform.emit(
        inbound('unrelated', 'Replies elsewhere', {
          ...group,
          replyTo: { id: 'earlier' },
        }),
      );
      await f.platform.emit(
        inbound('incognito', 'Private reply', {
          ...group,
          replyTo: { id: 'private' },
        }),
      );
      await f.platform.emit(
        inbound('incognito', 'Private reply edit', { ...group, edited: true }),
      );
      await f.platform.emit(inbound('command', '/status', group));
      await f.platform.emit(
        inbound('album', 'First album item', { ...group, albumId: 'album' }),
      );
      await f.platform.emit(
        inbound('album-part', 'Later album item', {
          ...group,
          albumId: 'album',
        }),
      );
      await progressed.promise;
      assert.deepEqual(
        batches.flatMap((blocks) =>
          blocks.flatMap(({ message }) => (message ? [message.id] : [])),
        ),
        ['album'],
      );
      assert.doesNotMatch(batches[0]![0]!.content, /replaces the earlier text/);
      if (cutoff === 'time') now += 60_001;
      await f.platform.emit(inbound('late', 'Too late', group));
      await f.platform.emit(
        inbound('source', 'Question edited too late', {
          ...group,
          edited: true,
        }),
      );
      await f.platform.emit(
        inbound('album', 'Context edited too late', { ...group, edited: true }),
      );
      finish.resolve();
      await f.gateway.idle();
      assert.equal(
        f.store.getMessage(chat, 'source')?.text,
        'Question edited too late',
      );
      assert.equal(
        f.store.getMessage(chat, 'album')?.text,
        'Context edited too late',
      );
      const task = f.store
        .listChatTasks(chat)
        .find(({ sourceMessageId }) => sourceMessageId === 'source')!;
      assert.deepEqual(
        f.store
          .getTaskExecution(task.id)
          ?.supplements.map(({ messageId }) => messageId),
        ['album'],
      );
    },
  );
}

for (const cap of ['messages', 'characters'] as const) {
  test(
    `group context counts follow-ups and edits toward the ${cap} cap`,
    { timeout: 5_000 },
    async (t) => {
      let now = 10_000;
      const entered = Promise.withResolvers<void>();
      const firstBatch = Promise.withResolvers<void>();
      const nextBatch = Promise.withResolvers<void>();
      const read = Promise.withResolvers<void>();
      const batches: (readonly ContextBlock[])[] = [];
      const f = await fixture(
        t,
        async function* (request, io) {
          assert.ok(io.contextSupplements);
          entered.resolve();
          await read.promise;
          for await (const batch of io.contextSupplements(request.signal)) {
            batches.push(batch.blocks);
            batch.delivered();
            if (batches.length === 2) break;
            firstBatch.resolve();
            await nextBatch.promise;
          }
          yield { type: 'text.final', text: 'Answer' };
        },
        true,
        { acceptsSupplements: true, now: () => now },
      );
      const group = { chatKind: 'group' } as const;
      await f.platform.emit(
        inbound('source', 'Question', { ...group, mentionsBot: true }),
      );
      await entered.promise;
      const limit = cap === 'messages' ? 20 : 2;
      const text = cap === 'messages' ? 'x' : 'x'.repeat(2_000);
      await f.platform.emit(
        inbound('source', text, { ...group, edited: true }),
      );
      for (let i = 0; i < limit; i++)
        await f.platform.emit(inbound(`follow-${i}`, text, group));
      read.resolve();
      await firstBatch.promise;
      assert.equal(batches[0]?.length, limit + 2);
      assert.equal(batches[0]?.[1]?.message?.id, 'source');
      await f.platform.emit(
        inbound('follow-0', 'Small', { ...group, edited: true }),
      );
      now += 60_001;
      nextBatch.resolve();
      await f.gateway.idle();
      assert.deepEqual(
        batches[1]?.map(({ source, trust, content }) => [
          source,
          trust,
          content,
        ]),
        [
          [
            'system',
            'trusted',
            '1 more message was posted; use history.search if needed.',
          ],
        ],
      );
    },
  );
}

test(
  'oldest queued normal task gets its reference context once in the first request',
  { timeout: 5_000 },
  async (t) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const requests: AgentRequest[] = [];
    const f = await fixture(
      t,
      async function* (request, io) {
        requests.push(request);
        if (requests.length === 1) {
          // No context window: the stream carries only other tasks' actions.
          assert.equal(io.contextFinished, undefined);
          entered.resolve();
          await release.promise;
        }
        yield { type: 'sessionId', sessionId: 'native' };
        yield { type: 'text.final', text: 'Answer' };
      },
      true,
      { acceptsSupplements: true },
    );
    const group = { chatKind: 'group' } as const;
    await f.platform.emit(inbound('limit', '/parallel 1', group));
    await f.platform.emit(inbound('ask', '/ask One-off', group));
    await entered.promise;
    await f.platform.emit(
      inbound('first', 'First question', { ...group, mentionsBot: true }),
    );
    await f.platform.emit(
      inbound('second', 'Second question', { ...group, mentionsBot: true }),
    );
    await f.platform.emit(inbound('follow-up', 'Tokyo', group));
    await f.platform.emit(
      inbound('first', 'Edited first question', { ...group, edited: true }),
    );
    await f.platform.emit(
      inbound('follow-up', 'Osaka', { ...group, edited: true }),
    );
    release.resolve();
    await f.gateway.idle();
    assert.equal(requests.length, 3);
    assert.deepEqual(
      requests[1]!.context
        .slice(-3)
        .map(({ source, message }) => [source, message?.id]),
      [
        ['message', 'first'],
        ['system', undefined],
        ['message', 'follow-up'],
      ],
    );
    assert.deepEqual(
      requests[1]!.context
        .filter(({ message }) =>
          ['first', 'follow-up'].includes(message?.id ?? ''),
        )
        .map(({ content }) => content),
      ['Edited first question', 'Osaka'],
    );
    const first = f.store
      .listChatTasks(chat)
      .find(({ sourceMessageId }) => sourceMessageId === 'first')!;
    assert.deepEqual(
      f.store
        .getTaskExecution(first.id)
        ?.supplements.map(({ messageId }) => messageId),
      ['follow-up'],
    );
    assert.ok(
      !requests[2]!.context.some(({ message }) => message?.id === 'follow-up'),
    );
  },
);

test(
  'unacknowledged group context is retried inside the source task',
  { timeout: 5_000 },
  async (t) => {
    const entered = Promise.withResolvers<void>();
    const requests: AgentRequest[] = [];
    const f = await fixture(
      t,
      async function* (request, io) {
        requests.push(request);
        if (requests.length === 1) {
          entered.resolve();
          assert.ok(io.contextSupplements);
          for await (const batch of io.contextSupplements(request.signal)) {
            assert.equal(batch.blocks.at(-1)?.content, 'Tokyo');
            break;
          }
          yield { type: 'text.final', text: 'Outdated answer' };
        } else {
          yield { type: 'text.final', text: 'Answer for Tokyo' };
        }
        yield { type: 'sessionId', sessionId: 'native' };
      },
      true,
      { acceptsSupplements: true },
    );
    const group = { chatKind: 'group' } as const;
    await f.platform.emit(
      inbound('source', 'Question', { ...group, mentionsBot: true }),
    );
    await entered.promise;
    await f.platform.emit(inbound('follow-up', 'Tokyo', group));
    await f.gateway.idle();
    assert.equal(requests.length, 2);
    assert.equal(requests[1]?.resumeSessionId, 'native');
    assert.deepEqual(
      f.platform.sent.map(({ replyTo, text }) => [replyTo, text]),
      [['source', 'Answer for Tokyo']],
    );
    const [task] = f.store.listChatTasks(chat);
    assert.deepEqual(
      f.store
        .getTaskExecution(task!.id)
        ?.supplements.map(({ messageId, contextOnly }) => [
          messageId,
          contextOnly,
        ]),
      [['follow-up', true]],
    );
  },
);

for (const kind of [
  'btw',
  'scheduled',
  'incognito-thread',
  'unsupported',
] as const) {
  test(`group context skips ${kind} tasks`, { timeout: 5_000 }, async (t) => {
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let runs = 0;
    const f = await fixture(
      t,
      async function* (request, io) {
        if (request.context.at(-1)?.content === 'Seed') {
          yield { type: 'text.final', text: 'Private answer' };
          return;
        }
        runs++;
        // No context window: the stream carries only other tasks' actions.
        assert.equal(io.contextFinished, undefined);
        entered.resolve();
        await finish.promise;
        yield { type: 'text.final', text: 'Answer' };
      },
      true,
      { acceptsSupplements: kind !== 'unsupported' },
    );
    const group = { chatKind: 'group' } as const;
    if (kind === 'scheduled') {
      await f.platform.emit(inbound('history', 'Earlier message', group));
      const at = Date.now() + 10;
      assert.ok(
        f.store.createSchedule(
          {
            ...chat,
            id: 'group-context-scheduled',
            action: { kind: 'agent', prompt: 'Question' },
            address: { chatId: chat.chatId },
            target: { chatId: chat.chatId },
            trigger: { kind: 'once', at },
            nextDueAt: at,
            status: 'active',
            timezone: 'UTC',
            missed: 'latest',
            createdBy: 'owner',
            deliveryApprovedBy: null,
            mentions: [],
          },
          Infinity,
        ),
      );
    } else if (kind === 'incognito-thread') {
      await f.platform.emit(inbound('seed', '/incognito Seed', group));
      await f.gateway.idle();
      const privateReply = f.platform.sent.at(-1)!;
      await f.platform.emit(
        inbound('source', 'Question', {
          ...group,
          mentionsBot: true,
          replyTo: { id: privateReply.messageId },
        }),
      );
    } else {
      await f.platform.emit(
        inbound('source', kind === 'btw' ? '/btw Question' : 'Question', {
          ...group,
          mentionsBot: true,
        }),
      );
    }
    await entered.promise;
    await f.platform.emit(inbound('follow-up', 'Tokyo', group));
    finish.resolve();
    await f.gateway.idle();
    assert.equal(runs, 1);
    const [task] = f.store.listChatTasks(chat);
    assert.deepEqual(f.store.getTaskExecution(task!.id)?.supplements, []);
  });
}

test(
  'a platform can detach and reattach while the gateway remains running',
  { timeout: 5_000 },
  async (t) => {
    const f = await fixture(t, async function* () {
      yield await Promise.resolve({ type: 'text.final', text: 'answer' });
    });
    await f.reconfigure(true, { platform: false });
    await assert.rejects(
      f.platform.emit(inbound('detached', 'cannot arrive')),
      /adapter attached/,
    );
    assert.equal(f.agentStarts, 1);
    assert.equal(f.agentStops, 0);

    await f.reconfigure(true);
    await until(t, () => f.platform.starts === 2);
    await f.platform.emit(inbound('reattached', 'can arrive'));
    await f.gateway.idle();
    assert.equal(f.platform.sent.at(-1)?.text, 'answer');
  },
);

test(
  'supplements still reach an agent that cannot read them while streaming',
  { timeout: 5_000 },
  async (t) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const requests: AgentRequest[] = [];
    const f = await fixture(t, async function* (request) {
      requests.push(request);
      if (requests.length === 1) {
        entered.resolve();
        await release.promise;
      }
      yield { type: 'sessionId', sessionId: 'native' };
      yield {
        type: 'text.final',
        text: requests.length === 1 ? 'First' : 'Supplement',
      };
    });
    await f.platform.emit(inbound('original', 'original'));
    await entered.promise;
    await f.platform.emit(
      inbound('supplement', 'more detail', { replyTo: { id: 'original' } }),
    );
    release.resolve();
    await f.gateway.idle();
    assert.equal(requests[1]?.resumeSessionId, 'native');
    assert.deepEqual(
      requests[1]?.context
        .filter(({ source }) => source === 'message')
        .map((block) => block.content),
      ['more detail'],
    );
    assert.deepEqual(
      requests[1]?.context.filter(isStableInstruction),
      requests[0]?.context.filter(isStableInstruction),
    );
    assert.deepEqual(
      f.platform.sent.map((message) => message.text),
      ['First\n\nSupplement'],
    );
    await f.trace.flush();
    const [task] = f.store.listChatTasks(chat);
    const record = await f.gateway.admin.task(task!.id);
    assert.deepEqual(
      record?.task.agentRuns?.map(({ prompt }) => [
        prompt?.resumed,
        prompt?.historyChars,
        prompt?.newChars,
      ]),
      [
        [false, 0, 'original'.length],
        [true, 0, 'more detail'.length],
      ],
    );
  },
);

test(
  'topic history, workspaces and approvals stay scoped while edits update text',
  { timeout: 5_000 },
  async (t) => {
    const requests: AgentRequest[] = [];
    let approvals = 0;
    const f = await fixture(t, async function* (request, io) {
      requests.push(request);
      if (request.context.at(-1)?.content === 'approve something') {
        const approved = await io.requestApproval({
          action: 'test.topic',
          resource: { type: 'global' },
        });
        if (approved) approvals++;
      }
      yield { type: 'text.final', text: 'answer' };
    });
    const room = {
      chatId: '-1001',
      chatKind: 'supergroup' as const,
      mentionsBot: true,
    };
    await f.platform.emit(
      inbound('info', 'old text', {
        ...room,
        threadId: '7',
        userId: 'member',
        mentionsBot: false,
      }),
    );
    await f.platform.emit(
      inbound('info', 'edited text', {
        ...room,
        threadId: '7',
        edited: true,
        userId: 'member',
      }),
    );
    await f.platform.emit(
      inbound('info', 'second topic', {
        ...room,
        threadId: '8',
        userId: 'member',
        mentionsBot: false,
      }),
    );
    assert.equal(requests.length, 0);
    await f.platform.emit(
      inbound('source', 'approve something', { ...room, threadId: '7' }),
    );
    await until(t, () => f.platform.sent.length === 1);
    const prompt = f.platform.sent[0];
    assert.ok(prompt?.buttons?.[0]);
    const callback = {
      type: 'callback' as const,
      chatId: room.chatId,
      userId: 'owner',
      messageId: prompt.messageId,
      callbackId: prompt.buttons[0].id,
    };
    await f.platform.emit({ ...callback, threadId: '8' });
    assert.equal(approvals, 0);
    await f.platform.emit({ ...callback, threadId: '7' });
    await f.gateway.idle();
    assert.equal(approvals, 1);
    await f.platform.emit(
      inbound('source', 'next one', { ...room, threadId: '8' }),
    );
    await f.gateway.idle();

    assert.ok(requests[0]?.workdir.endsWith('/-1001_7'));
    assert.ok(requests[1]?.workdir.endsWith('/-1001_8'));
    assert.ok(
      requests[0]?.context.some((block) => block.content === 'edited text'),
    );
    assert.equal(
      requests[0]?.context.some((block) =>
        ['old text', 'second topic'].includes(block.content),
      ),
      false,
    );
    assert.ok(
      requests[1]?.context.some((block) => block.content === 'second topic'),
    );
    assert.equal(
      requests[1]?.context.some((block) => block.content === 'edited text'),
      false,
    );
    assert.deepEqual(
      f.platform.sent.map((message) => [message.chatId, message.threadId]),
      [
        ['-1001', '7'],
        ['-1001', '7'],
        ['-1001', '8'],
      ],
    );
  },
);

test('commands addressed to another bot are recorded without running an agent', async (t) => {
  let runs = 0;
  const f = await fixture(t, async function* () {
    runs++;
    yield { type: 'text.final', text: 'Agent reply' };
  });
  Object.assign(f.platform.platform, { botIdentity: { username: 'our_bot' } });
  const event = inbound('foreign', '/status@other_bot args', {
    mentionsBot: true,
    repliesToBot: true,
  });
  await f.platform.emit(event);
  await f.gateway.idle();
  assert.equal(f.store.getMessage(chat, event.messageId)?.text, event.text);
  assert.equal(runs, 0);
  assert.deepEqual(f.platform.sent, []);
});

test('LINE isSelf mentions and the bot identity reach the agent and the mention survives in history', async (t) => {
  const requests: AgentRequest[] = [];
  const f = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      yield { type: 'text.final', text: 'Done' };
    },
    true,
    {
      context: { recentMessages: 10, summary: { enabled: false } },
      platformKind: 'line',
    },
  );
  const api = new LineApi(
    async () =>
      Response.json({
        userId: 'bot',
        basicId: '@test-bot',
        displayName: '日太０２',
      }),
    'fixture',
  );
  Object.assign(f.platform.platform, {
    botIdentity: await api.identity(AbortSignal.timeout(1000)),
  });
  await f.platform.emit(
    inbound('allow', '/allowlist add', { chatKind: 'group' }),
  );
  for (const id of ['mention', 'follow-up']) {
    const mapped = mapEvent(
      {
        type: 'message',
        source: { type: 'group', groupId: chat.chatId, userId: 'member' },
        message: {
          id,
          type: 'text',
          text: '@日太０２ 來張海綿寶寶梗圖看看實力。',
          mention: { mentionees: [{ type: 'user', isSelf: true }] },
        },
      },
      { emit: f.platform.emit },
    );
    assert.ok(mapped);
    await f.platform.emit(mapped.inbound);
    await f.gateway.idle();
  }
  const [first, second] = requests;
  assert.ok(first && second);
  assert.ok(
    first.context.some(
      ({ source, trust, content }) =>
        source === 'system' &&
        trust === 'trusted' &&
        content.includes('"日太０２" ("@test-bot")'),
    ),
  );
  const current = first.context.find(
    ({ message }) => message?.id === 'mention',
  );
  assert.ok(current?.message);
  assert.equal(JSON.parse(renderContextLine(current)).mentionsYou, true);
  assert.equal('repliesToYou' in current.message, false);
  const historical = second.context.find(
    ({ message }) => message?.id === 'mention',
  );
  assert.equal(historical?.message?.mentionsYou, true);
  const task = f.store
    .listChatTasks({ ...chat, adapterId: f.adapterId })
    .find(({ sourceMessageId }) => sourceMessageId === 'follow-up');
  assert.ok(task);
  const execution = await f.gateway.admin.task(task.id);
  assert.equal(
    execution?.context.find(({ message }) => message?.id === 'mention')?.kind,
    'history',
  );
  assert.equal(
    f.store.getMessage({ ...chat, adapterId: f.adapterId }, 'mention')?.metadata
      ?.mentionsBot,
    true,
  );
});

test('a Telegram owner reply carries repliesToYou without a mention', async (t) => {
  const requests: AgentRequest[] = [];
  const f = await fixture(t, async function* (request) {
    requests.push(request);
    yield { type: 'text.final', text: 'Done' };
  });
  f.platform.platform.capabilities.ownerReplyTriggers = true;
  const bot = { id: '42', username: 'testbot', displayName: 'Test Bot' };
  const update = mapUpdate(
    {
      message: {
        chat: { id: -1001, type: 'group' },
        from: { id: 79 },
        message_id: 2,
        reply_to_message: { message_id: 1, from: { id: 42, is_bot: true } },
        text: 'Follow-up reply',
      },
    },
    bot,
  );
  assert.equal(update?.type, 'message');
  await f.platform.emit({ ...update, userId: 'owner' });
  await f.gateway.idle();
  const current = requests[0]?.context.find(
    ({ message }) => message?.id === '2',
  );
  assert.ok(current?.message);
  assert.equal(JSON.parse(renderContextLine(current)).repliesToYou, true);
  assert.equal('mentionsYou' in current.message, false);
});

test('a forward in a group does not address the bot through its text', async (t) => {
  const requests: AgentRequest[] = [];
  const f = await fixture(t, async function* (request) {
    requests.push(request);
    yield { type: 'text.final', text: 'Done' };
  });
  const bot = { id: '42', username: 'testbot', displayName: 'Test Bot' };
  const tagged = '@testbot 查一下這個';
  const forwardOrigin = {
    type: 'user',
    sender_user: { id: 9, first_name: '日太' },
    date: 1796701101,
  };
  const telegram = (
    messageId: number,
    text: string,
    extra: Record<string, unknown> = {},
    room: Record<string, unknown> = { id: -1001, type: 'supergroup' },
  ) => {
    const update = mapUpdate(
      {
        message: {
          chat: room,
          from: { id: 79 },
          message_id: messageId,
          text,
          entities: text.startsWith('@testbot')
            ? [{ type: 'mention', offset: 0, length: 8 }]
            : [{ type: 'bot_command', offset: 0, length: text.indexOf(' ') }],
          ...extra,
        },
      },
      bot,
    );
    assert.equal(update?.type, 'message');
    return { ...update, userId: 'owner' };
  };
  const group = { adapterId, chatId: '-1001' };
  const decision = (room: ChatRef, messageId: string) => {
    const seq = f.store.getMessage(room, messageId)!.seq;
    return f.store.triggersForMessages([seq]).get(seq);
  };
  const current = (messageId: string) =>
    requests
      .flatMap(({ context }) => context)
      .find(({ message }) => message?.id === messageId)?.message;

  // A forward that tags the bot in a group: no task, stored as a forward.
  await f.platform.emit(telegram(1, tagged, { forward_origin: forwardOrigin }));
  await f.gateway.idle();
  assert.equal(requests.length, 0);
  assert.equal(decision(group, '1')?.reason, 'forwarded');
  assert.equal(decision(group, '1')?.triggered, false);
  const stored = f.store.getMessage(group, '1');
  assert.equal(stored?.text, tagged);
  assert.equal(stored?.metadata?.forwarded, true);
  assert.equal(stored?.metadata?.forwardOrigin?.sender?.name, '日太');
  assert.equal(stored?.metadata?.mentionsBot, undefined);

  // Commands in a group forward do not run, with or without the bot's name.
  await f.platform.emit(
    telegram(2, '/trigger always', { forward_origin: forwardOrigin }),
  );
  await f.platform.emit(
    telegram(3, '/trigger@testbot always', { forward_origin: forwardOrigin }),
  );
  await f.gateway.idle();
  assert.equal(f.store.getChat(group)?.triggerMode ?? null, null);
  assert.equal(decision(group, '2')?.reason, 'forwarded');
  assert.equal(decision(group, '3')?.reason, 'forwarded');
  assert.equal(
    f.platform.sent.filter(({ chatId }) => chatId === '-1001').length,
    0,
  );
  assert.equal(requests.length, 0);

  // The same text sent, not forwarded, still mentions the bot.
  await f.platform.emit(telegram(4, tagged));
  await f.gateway.idle();
  assert.equal(decision(group, '4')?.reason, 'mention');
  assert.equal(current('4')?.mentionsYou, true);

  // A reply that tags the bot on the forward triggers and reads it; the
  // forward in its history still does not mention the bot.
  await f.platform.emit(
    telegram(5, '@testbot 這是什麼', {
      reply_to_message: {
        message_id: 1,
        from: { id: 79 },
        forward_origin: forwardOrigin,
        text: tagged,
      },
    }),
  );
  await f.gateway.idle();
  assert.equal(decision(group, '5')?.reason, 'mention');
  assert.equal(current('5')?.mentionsYou, true);
  assert.equal(current('5')?.replyTo?.text, tagged);
  const forward = requests
    .at(-1)
    ?.context.find(({ message }) => message?.id === '1')?.message;
  assert.equal(forward?.forwarded && typeof forward.forwarded, 'object');
  assert.equal(forward && 'mentionsYou' in forward, false);

  // A forward in a DM is sent for the bot to read and keeps its mention.
  await f.platform.emit(
    telegram(
      6,
      tagged,
      { forward_origin: forwardOrigin },
      { id: 79, type: 'private' },
    ),
  );
  await f.gateway.idle();
  assert.equal(decision({ adapterId, chatId: '79' }, '6')?.triggered, true);
  assert.equal(current('6')?.mentionsYou, true);
});

test('a forward in a group triggers only by the chat setting', () => {
  const forward = inbound('f', '@testbot /status', {
    chatKind: 'group',
    forwarded: true,
  });
  assert.deepEqual(decideTrigger(forward, true, true), {
    triggered: false,
    reason: 'forwarded',
  });
  assert.deepEqual(decideTrigger(forward, true, true, false, 'always'), {
    triggered: true,
    reason: 'always',
  });
  assert.deepEqual(decideTrigger(forward, true, true, false, 'off'), {
    triggered: false,
    reason: 'off',
  });
});

test('stores trigger reasons for skipped messages, duplicates, deletions and commands without private raw data', async (t) => {
  const f = await fixture(t, async function* () {});
  const dm = inbound('normal', 'text');
  const group = { ...dm, chatKind: 'group' as const };
  for (const [message, owner, allowlisted, reason, triggered] of [
    [dm, true, false, 'dm-owner', true],
    [{ ...group, mentionsBot: true }, false, true, 'mention', true],
    [{ ...group, repliesToBot: true }, false, true, 'reply-to-bot', true],
    [{ ...group, mentionsBot: true }, false, false, 'not-allowlisted', false],
    [group, false, true, 'not-addressed', false],
    [
      { ...group, addressedToOther: true },
      true,
      true,
      'addressed-to-other',
      false,
    ],
    [
      { ...group, botMessage: true, mentionsBot: true },
      false,
      true,
      'mention',
      true,
    ],
  ] as const) {
    assert.deepEqual(decideTrigger(message, owner, allowlisted), {
      triggered,
      reason,
    });
    assert.equal(shouldTrigger(message, owner, allowlisted), triggered);
  }
  const raw = { text: 'standby', attachments: '界'.repeat(1000) };
  const skipped = inbound('skip', 'standby', {
    chatKind: 'group',
    userId: 'member',
    raw,
  });
  await f.platform.emit(skipped);
  await f.platform.emit(skipped);
  const saved = f.store.getMessage(chat, 'skip')!;
  assert.deepEqual(f.gateway.admin.messageRaw(chat, saved.seq), raw);
  assert.equal(
    f.gateway.admin.chat(chat)?.messages[0]?.trigger?.reason,
    'not-addressed',
  );
  await f.platform.emit({
    type: 'delete',
    chatId: chat.chatId,
    messageId: 'skip',
  });
  await f.platform.emit(
    inbound('private', '/setup pair fixture-code', {
      raw: { text: '/setup pair fixture-code' },
    }),
  );
  await f.gateway.idle();
  const command = f.store.getMessage(chat, 'private')!;
  assert.equal(command.text, '/setup [redacted]');
  assert.equal(f.gateway.admin.messageRaw(chat, command.seq), null);
  assert.deepEqual(
    f.gateway.admin
      .chat(chat)
      ?.messages.filter(({ direction }) => direction === 'inbound')
      .map(({ trigger }) => trigger?.reason),
    ['command', 'deleted'],
  );
  assert.deepEqual(
    f.trace.recent
      .filter(({ name }) => name === 'trigger.decided')
      .map(({ attrs }) => [attrs.reason, attrs.triggered]),
    [
      ['not-addressed', false],
      ['duplicate', false],
      ['deleted', false],
      ['command', true],
    ],
  );
  assert.equal(f.store.listChatTasks(chat).length, 0);
});

test(
  '/trigger always lets group messages trigger without a mention',
  { timeout: 10_000 },
  async (t) => {
    for (const [message, owner, allowlisted, reason, triggered] of [
      [inbound('a', 'Hi', { chatKind: 'group' }), false, true, 'always', true],
      [inbound('b', 'Hi', { chatKind: 'group' }), true, false, 'always', true],
      [
        inbound('c', 'Hi', { chatKind: 'group' }),
        false,
        false,
        'not-addressed',
        false,
      ],
      [
        inbound('d', 'Hi', { chatKind: 'group', botMessage: true }),
        false,
        true,
        'not-addressed',
        false,
      ],
      [
        inbound('e', 'Hi', { chatKind: 'group', addressedToOther: true }),
        false,
        true,
        'addressed-to-other',
        false,
      ],
    ] as const)
      assert.deepEqual(
        decideTrigger(message, owner, allowlisted, false, true),
        { triggered, reason },
      );

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const requests: AgentRequest[] = [];
    const f = await fixture(
      t,
      async function* (request) {
        requests.push(request);
        if (requests.length === 1) {
          entered.resolve();
          await release.promise;
        }
        yield { type: 'text.final', text: `Answer ${requests.length}` };
      },
      true,
      { acceptsSupplements: true },
    );
    const group = { chatKind: 'group', userId: 'member' } as const;
    await f.platform.emit(
      inbound('dm-trigger', '/trigger always', { chatKind: 'dm' }),
    );
    await f.platform.emit(
      inbound('set', '/trigger always', { chatKind: 'group' }),
    );
    await f.platform.emit(
      inbound('allow', '/allowlist add', { chatKind: 'group' }),
    );
    f.store.setParallelLimit(chat, 1);
    await f.gateway.idle();
    assert.deepEqual(
      f.platform.sent.map(({ text, format }) =>
        format === 'markdown'
          ? renderMarkdown(text, new Map(), false).text
          : text,
      ),
      [
        'Trigger modes apply to group chats only.',
        'I now read every message in this group and reply when it helps. Use /trigger mention to reply only when mentioned.',
        'Chat allowlisted.',
      ],
    );
    assert.equal(f.store.getChat(chat)?.triggerMode, 'always');

    await f.platform.emit(inbound('first', 'First', group));
    await entered.promise;
    await f.platform.emit(inbound('second', 'Second', group));
    await f.platform.emit(inbound('third', 'Third', group));
    await f.platform.emit(
      inbound('bot', 'From a bot', { ...group, botMessage: true }),
    );
    release.resolve();
    await f.gateway.idle();
    // The bot message stays unaddressed context, so the first task reruns with it.
    assert.deepEqual(
      requests.map(({ context }) => context.at(-1)?.content),
      ['First', 'From a bot', 'Third'],
    );
    assert.ok(
      requests.every(({ context }) =>
        context.some(({ content }) => /sends you every message/.test(content)),
      ),
    );
    const tasks = f.store.listChatTasks(chat);
    assert.equal(tasks.length, 2);
    const queued = tasks.find(
      ({ sourceMessageId }) => sourceMessageId === 'second',
    );
    assert.deepEqual(
      f.store
        .getTaskExecution(queued!.id)
        ?.supplements.map(({ messageId, contextOnly }) => [
          messageId,
          contextOnly,
        ]),
      [['third', true]],
    );
    assert.deepEqual(
      f.gateway.admin
        .chat(chat)
        ?.messages.filter(({ direction }) => direction === 'inbound')
        .map(({ trigger }) => [trigger?.messageId, trigger?.reason]),
      [
        ['bot', 'not-addressed'],
        ['third', 'always'],
        ['second', 'always'],
        ['first', 'always'],
        ['allow', 'command'],
        ['set', 'command'],
        ['dm-trigger', 'command'],
      ],
    );

    await f.platform.emit(
      inbound('reset', '/trigger mention', { chatKind: 'group' }),
    );
    await f.platform.emit(inbound('quiet', 'Quiet', group));
    await f.gateway.idle();
    assert.equal(f.store.getChat(chat)?.triggerMode, 'mention');
    assert.equal(f.store.listChatTasks(chat).length, 2);
  },
);

test(
  '/trigger off stores mentions and replies, preserves queued work, and can be switched back',
  { timeout: 5_000 },
  async (t) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const inputs: (string | undefined)[] = [];
    const { gateway, platform, store } = await fixture(
      t,
      async function* (request) {
        const input = request.context.at(-1)?.content;
        inputs.push(input);
        if (input === 'First question') {
          entered.resolve();
          await release.promise;
        }
        yield { type: 'text.final', text: 'Answer' };
      },
    );
    const group = { chatKind: 'group' } as const;
    const member = { ...group, userId: 'member' };
    await platform.emit(inbound('limit', '/parallel 1', group));
    await platform.emit(inbound('allow-off', '/allowlist add', group));
    await platform.emit(inbound('enable-always', '/trigger always', group));
    await platform.emit(inbound('first', 'First question', member));
    try {
      await entered.promise;
      await platform.emit(inbound('queued', 'Queued question', member));
      assert.equal(
        store
          .listChatTasks(chat)
          .find(({ sourceMessageId }) => sourceMessageId === 'queued')?.status,
        'queued',
      );
      await platform.emit(inbound('trigger-menu', '/trigger', group));
      const menu = platform.sent.at(-1)!;
      assert.match(menu.text, /^Trigger: always\b/);
      assert.deepEqual(
        menu.buttons?.map(({ label }) => label),
        ['always', 'mention', 'off'],
      );
      await platform.emit({
        type: 'callback',
        callbackId: menu.buttons![2]!.id,
        chatId: menu.chatId,
        messageId: menu.messageId,
        userId: 'owner',
      });
      assert.equal(store.getChat(chat)?.triggerMode, 'off');
      assert.match(
        platform.feedback.at(-1)?.decisionText ?? '',
        /Group messages no longer start agent tasks/,
      );
      await platform.emit(inbound('off-menu', '/trigger', group));
      assert.match(platform.sent.at(-1)?.text ?? '', /^Trigger: off\b/);

      await platform.emit(
        inbound('blocked-mention', 'Mention while off', {
          ...member,
          mentionsBot: true,
        }),
      );
      await platform.emit(
        inbound('blocked-reply', 'Reply while off', {
          ...member,
          repliesToBot: true,
          replyTo: { id: menu.messageId },
        }),
      );
      assert.equal(
        store.getMessage(chat, 'blocked-mention')?.text,
        'Mention while off',
      );
      assert.equal(
        store.getMessage(chat, 'blocked-reply')?.text,
        'Reply while off',
      );
      for (const messageId of ['blocked-mention', 'blocked-reply']) {
        const decision = gateway.admin
          .chat(chat)
          ?.messages.find(
            ({ trigger }) => trigger?.messageId === messageId,
          )?.trigger;
        assert.equal(decision?.reason, 'off');
        assert.equal(decision?.triggered, false);
      }
      assert.equal(store.listChatTasks(chat).length, 2);
    } finally {
      release.resolve();
    }
    await gateway.idle();
    assert.deepEqual(inputs, ['First question', 'Queued question']);
    assert.deepEqual(
      store.listChatTasks(chat).map(({ status }) => status),
      ['sent', 'sent'],
    );

    await platform.emit(inbound('restore-mention', '/trigger mention', group));
    assert.equal(store.getChat(chat)?.triggerMode, 'mention');
    await platform.emit(inbound('still-quiet', 'Unaddressed message', member));
    await platform.emit(
      inbound('mention', 'Mention after restoring', {
        ...member,
        mentionsBot: true,
      }),
    );
    await gateway.idle();
    assert.deepEqual(inputs, [
      'First question',
      'Queued question',
      'Mention after restoring',
    ]);
  },
);

test(
  'guided chat setup logs a redacted unexpected error and keeps the generic reply',
  { timeout: 5_000 },
  async (t) => {
    const f = await fixture(t, async function* () {}, true, {
      plugins: [
        {
          name: 'failing-setup',
          agents: {
            broken: ({ id }) => ({
              id,
              kind: 'broken',
              loop: 'external',
              async *run() {},
            }),
          },
          setupSteps: [
            {
              id: 'check',
              title: 'Check the connector',
              run() {
                throw new Error('Connector broke with sk-fixture-secret');
              },
            },
          ],
        },
      ],
    });
    await f.platform.emit(
      inbound('setup', '/setup add agent broken --id demo-broken'),
    );
    await until(t, () =>
      f.platform.sent.some(({ text }) =>
        text.startsWith('Setup could not complete.'),
      ),
    );
    const { error, ...entry } =
      f.logs.find(({ event }) => event === 'setup.failed') ?? {};
    assert.deepEqual(entry, {
      level: 'error',
      event: 'setup.failed',
      adapterId,
      category: 'agent',
      kind: 'broken',
      step: 'check',
    });
    assert.match(
      error ?? '',
      /^Error: Connector broke with \[redacted\]\n\s+at /u,
    );
    assert.equal(error?.includes('sk-fixture-secret'), false);
    const span = f.trace.recent.find(
      ({ name, status }) => name === 'setup.step' && status === 'error',
    );
    assert.equal(span?.attrs.error, error);
  },
);

test('renders an old quoted file and downloads only attachments in the current chat', async (t) => {
  const requests: AgentRequest[] = [];
  const downloads: string[] = [];
  const f = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      const tool = request.tools.find(({ name }) => name === 'attachment.get');
      assert.ok(tool);
      const { items } = (await tool.run({
        items: [
          { messageId: 'original', index: 0 },
          { messageId: 'other-chat-file', index: 0 },
          { messageId: 'never-seen', index: 0 },
        ],
      })) as {
        items: {
          error?: string;
          index: number;
          messageId: string;
          mime?: string;
          path?: string;
          size?: number;
        }[];
      };
      const [saved, foreign, embedded] = items;
      assert.ok(saved?.path && embedded?.path);
      assert.equal(saved.messageId, 'original');
      assert.equal(saved.mime, 'application/pdf');
      assert.equal(saved.size, 3);
      assert.ok(saved.path.startsWith(request.workdir + '/'));
      assert.equal(await readFile(saved.path, 'utf8'), 'PDF');
      assert.deepEqual(foreign, {
        messageId: 'other-chat-file',
        index: 0,
        error: 'Attachment not found in this conversation',
      });
      assert.equal(embedded.messageId, 'never-seen');
      assert.equal(await readFile(embedded.path, 'utf8'), 'PDF');
      await assert.rejects(
        tool.run({
          items: [
            { messageId: 'other-chat-file', index: 0 },
            { messageId: 'original', index: 3 },
          ],
        }),
        {
          message:
            'Attachment 0 of message other-chat-file: Attachment not found in this conversation\n' +
            'Attachment 3 of message original: Attachment not found in this conversation',
        },
      );
      yield { type: 'text.final', text: 'pong' };
    },
    true,
    {
      context: { recentMessages: 1, summary: { enabled: false } },
      downloadAttachment: async ({ fileId }) => {
        assert.ok(fileId);
        downloads.push(fileId);
        return { bytes: Buffer.from('PDF'), mime: 'application/pdf' };
      },
    },
  );
  const file = {
    index: 0,
    kind: 'file',
    fileId: 'remote-original',
    name: 'record.pdf',
    mime: 'application/pdf',
    size: 3,
  } as const;
  await f.platform.emit(
    inbound('other-chat-file', '', {
      chatId: 'another-room',
      userId: 'member',
      attachments: [file],
    }),
  );
  await f.platform.emit(
    inbound('original', '', {
      userId: 'member',
      userDisplay: 'Ada',
      at: 1,
      attachments: [file],
    }),
  );
  await f.platform.emit(
    inbound('snapshot', 'Old reply', {
      userId: 'member',
      replyTo: {
        id: 'never-seen',
        text: '',
        attachments: [{ ...file, fileId: 'remote-snapshot' }],
      },
    }),
  );
  await f.platform.emit(
    inbound('latest', 'What does this say?', {
      at: 2,
      userDisplay: 'Owner',
      replyTo: { id: 'original', quote: 'part' },
    }),
  );
  await f.gateway.idle();
  const context = requests[0]?.context
    .filter((block) => block.source === 'message')
    .map(renderContextLine);
  assert.equal(context?.length, 1);
  const expectedReply = {
    id: 'original',
    text: '[file]',
    from: ['member', 'Ada'],
    attachments: [
      {
        index: 0,
        kind: 'file',
        name: 'record.pdf',
        mime: 'application/pdf',
        size: 3,
      },
    ],
    quote: 'part',
  };
  assert.deepEqual(JSON.parse(context![0]!), {
    source: 'message',
    trust: 'owner',
    content: 'What does this say?',
    id: 'latest',
    at: 2,
    from: ['owner', 'Owner'],
    replyTo: { ...expectedReply, replyChain: [expectedReply] },
  });
  assert.deepEqual(downloads, ['remote-original', 'remote-snapshot']);
  assert.equal(f.store.getMessage(chat, 'original')?.text, '[file]');
  const task = f.store
    .listChatTasks(chat)
    .find(({ sourceMessageId }) => sourceMessageId === 'latest');
  assert.ok(task);
  assert.deepEqual(
    f.store.taskToolCalls([task.id]).map(({ name, status }) => [name, status]),
    [
      ['attachment.get', 'ok'],
      ['attachment.get', 'error'],
    ],
  );
});

test(
  'LINE stickers use cached descriptions for later messages and replies',
  { timeout: 10_000 },
  async (t) => {
    if (spawnSync('ffmpeg', ['-version']).status !== 0) {
      t.skip('ffmpeg is unavailable on PATH');
      return;
    }
    const png = execFileSync('ffmpeg', [
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=red:s=80x40',
      '-frames:v',
      '1',
      '-threads',
      '1',
      '-c:v',
      'png',
      '-f',
      'image2pipe',
      'pipe:1',
    ]);
    const downloads: string[] = [];
    let available = true;
    const api = new LineApi(async (input) => {
      const path = new URL(String(input)).pathname;
      downloads.push(path);
      return path.includes('/12/') || (!available && path.includes('/11/'))
        ? new Response(null, { status: 503 })
        : new Response(new Uint8Array(png), {
            headers: { 'Content-Type': 'image/png' },
          });
    }, 'fixture');
    const requests: AgentRequest[] = [];
    const description = 'A happy red character waves.';
    const f = await fixture(
      t,
      async function* (request) {
        if (request.purpose === 'sticker-index') {
          assert.equal(request.model, 'sticker-model');
          assert.equal(request.thinking, 'low');
          assert.deepEqual(request.tools, []);
          assert.equal(request.images?.[0]?.mime, 'image/png');
          assert.match(request.context[0]!.content, /do not transcribe/);
          assert.doesNotMatch(
            JSON.stringify(request.context),
            /happy|legacy|owner/,
          );
          yield { type: 'model', model: 'resolved-sticker-model' };
          yield { type: 'text.final', text: description };
          return;
        }
        requests.push(request);
        const current = request.context.findLast(
          ({ message }) => message,
        )?.message;
        if (current?.id === 'quote' || current?.id === 'quote-cached') {
          const tool = request.tools.find(
            ({ name }) => name === 'attachment.get',
          );
          assert.ok(tool);
          const saved = await getAttachment(tool, current.replyTo?.id, 0);
          assert.equal(saved.mime, 'image/png');
          assert.deepEqual(await readFile(saved.path), png);
        }
        yield { type: 'text.final', text: 'Sticker received' };
      },
      true,
      {
        context: { recentMessages: 1, summary: { enabled: false } },
        downloadAttachment: api.downloadAttachment.bind(api),
        imageLimits: { maxBytes: 1024, maxEdge: 40, sourceMaxBytes: 1024 },
        platformKind: 'line',
        stickers: { model: 'sticker-model' },
        thinkingLevels: async () => ['low', 'high'],
      },
    );
    useLineStickers(f.platform.platform);
    async function emitLine(message: Record<string, unknown>) {
      const mapped = mapEvent(
        {
          type: 'message',
          source: { type: 'user', userId: 'owner' },
          message,
        },
        { emit: f.platform.emit },
      );
      assert.ok(mapped);
      await f.platform.emit({ ...mapped.inbound, chatId: chat.chatId });
      await f.gateway.idle();
    }
    await emitLine({
      type: 'sticker',
      id: 'available',
      stickerId: '11',
      stickerResourceType: 'ANIMATION',
      keywords: ['happy'],
    });
    await until(t, () => Boolean(f.store.getStickerDescription('line', '11')));
    assert.deepEqual(f.store.getStickerDescription('line', '11'), {
      platformKind: 'line',
      stickerId: '11',
      description,
      keywords: ['happy'],
      emoji: undefined,
      model: 'resolved-sticker-model',
      createdAt: f.store.getStickerDescription('line', '11')!.createdAt,
    });
    available = false;
    await emitLine({ type: 'sticker', id: 'again', stickerId: '11' });
    assert.equal(requests[1]?.images, undefined);
    const cached = requests[1]?.context.find(
      ({ message }) => message?.id === 'again',
    );
    assert.equal(cached?.message?.attachments?.[0]?.description, description);
    assert.deepEqual(cached?.message?.attachments?.[0]?.keywords, ['happy']);
    assert.equal(downloads.length, 2);
    const againTask = f.store
      .listChatTasks({ ...chat, adapterId: f.adapterId })
      .find(({ sourceMessageId }) => sourceMessageId === 'again');
    assert.ok(againTask);
    const execution = await f.gateway.admin.task(againTask.id);
    assert.equal(
      execution?.input?.[0]?.message?.attachments?.[0]?.description,
      description,
    );

    available = true;
    await emitLine({
      type: 'text',
      id: 'quote-cached',
      text: 'Describe this sticker in detail',
      quotedMessageId: 'available',
    });
    assert.equal(requests[2]?.images, undefined);
    const quoted = requests[2]?.context.find(
      ({ message }) => message?.id === 'quote-cached',
    );
    assert.equal(
      quoted?.message?.replyTo?.attachments?.[0]?.description,
      description,
    );
    await emitLine({
      type: 'sticker',
      id: 'unavailable',
      stickerId: '12',
      keywords: ['sparkle'],
    });
    await f.platform.emit(
      inbound('legacy', '[sticker]', {
        userId: 'member',
        attachments: [
          { kind: 'sticker', index: 0, stickerId: '13', keywords: ['hello'] },
        ],
      }),
    );
    await emitLine({
      type: 'text',
      id: 'quote',
      text: 'What is this?',
      quotedMessageId: 'legacy',
    });

    assert.deepEqual(
      f.platform.sent.map(({ text }) => text),
      Array(5).fill('Sticker received'),
    );
    for (const [index, messageId] of [
      [0, 'available'],
      [4, 'legacy'],
    ] as const) {
      const images = requests[index]?.images;
      assert.equal(images?.length, 1);
      assert.equal(images[0]?.mime, 'image/png');
      assert.deepEqual(images[0]?.source, { messageId, index: 0 });
      const resized = Buffer.from(images[0]!.data, 'base64');
      assert.equal(resized.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      assert.equal(resized.readUInt32BE(16), 40);
      assert.equal(resized.readUInt32BE(20), 20);
    }
    assert.equal(requests[3]?.images?.length ?? 0, 0);
    const fallback = requests[3]?.context.find(
      ({ message }) => message?.id === 'unavailable',
    );
    assert.equal(fallback?.content, '[sticker]');
    assert.deepEqual(fallback.message?.attachments?.[0]?.keywords, ['sparkle']);
    assert.ok(f.logs.some(({ event }) => event === 'media.prepare_failed'));
    await until(t, () => Boolean(f.store.getStickerDescription('line', '13')));
    assert.deepEqual(
      downloads.toSorted(),
      [11, 11, 11, 12, 12, 13, 13, 13].map(
        (id) => `/stickershop/v1/sticker/${id}/android/sticker.png`,
      ),
    );
    await f.platform.emit(inbound('cache-count', '/sticker'));
    assert.match(f.platform.sent.at(-1)!.text, /Cached single stickers · 2/);
  },
);

test(
  'single-sticker jobs wait for the task, deduplicate across chats and back off for ten minutes',
  { timeout: 10_000 },
  async (t) => {
    if (spawnSync('ffmpeg', ['-version']).status !== 0) {
      t.skip('ffmpeg is unavailable');
      return;
    }
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const finishTask = Promise.withResolvers<void>();
    const failDescription = Promise.withResolvers<void>();
    const requests: AgentRequest[] = [];
    let descriptions = 0;
    const f = await fixture(
      t,
      async function* (request) {
        if (request.purpose === 'sticker-index') {
          if (++descriptions === 1) {
            await failDescription.promise;
            throw new Error('Temporary description failure');
          }
          yield { type: 'text.final', text: 'A smiling sticker.' };
          return;
        }
        requests.push(request);
        if (requests.length === 1) await finishTask.promise;
        yield { type: 'text.final', text: 'Done' };
      },
      true,
      {
        context: { recentMessages: 1, summary: { enabled: false } },
        downloadAttachment: async () => ({
          bytes: staticStickerPng,
          mime: 'image/png',
        }),
        imageLimits: { maxBytes: 1024, maxEdge: 64 },
        platformKind: 'line',
      },
    );
    useLineStickers(f.platform.platform);
    t.after(() => {
      finishTask.resolve();
      failDescription.resolve();
    });
    const send = (messageId: string, chatId = chat.chatId) =>
      f.platform.emit(
        inbound(messageId, '', {
          chatId,
          attachments: [{ kind: 'sticker', index: 0, stickerId: '123' }],
        }),
      );
    await send('first');
    await until(t, () => requests.length === 1);
    assert.equal(requests[0]?.images?.length, 1);
    assert.equal(descriptions, 0);
    assert.equal(f.platform.sent.length, 0);
    finishTask.resolve();
    await until(t, () => descriptions === 1);
    assert.equal(f.platform.sent.length, 1);
    await send('concurrent', 'another-chat');
    await f.gateway.idle();
    assert.equal(requests[1]?.images?.length, 1);
    assert.equal(descriptions, 1);
    failDescription.resolve();
    await until(t, () =>
      f.logs.some(({ event }) => event === 'sticker.index_failed'),
    );
    assert.equal(f.store.countStickerDescriptions(), 0);

    t.mock.timers.tick(10 * 60_000 - 1);
    await send('during-backoff');
    await f.gateway.idle();
    assert.equal(requests[2]?.images?.length, 1);
    await setImmediate();
    assert.equal(descriptions, 1);
    t.mock.timers.tick(1);
    await send('after-backoff');
    await until(t, () => f.store.countStickerDescriptions() === 1);
    assert.equal(requests[3]?.images?.length, 1);
    assert.equal(descriptions, 2);
  },
);

test(
  'Telegram uses the set description by unique ID and lets blocked sets fall back to images',
  { timeout: 10_000 },
  async (t) => {
    if (spawnSync('ffmpeg', ['-version']).status !== 0) {
      t.skip('ffmpeg is unavailable');
      return;
    }
    const requests: AgentRequest[] = [];
    const downloads: string[] = [];
    const f = await fixture(
      t,
      async function* (request) {
        if (request.purpose === 'sticker-index') {
          assert.match(request.context[0]!.content, /^Describe this sticker/);
          yield { type: 'text.final', text: 'A smiling dog jumps.' };
          return;
        }
        requests.push(request);
        yield { type: 'text.final', text: 'Done' };
      },
      true,
      {
        context: { recentMessages: 1, summary: { enabled: false } },
        downloadAttachment: async (attachment) => {
          downloads.push(attachment.fileId!);
          return { bytes: staticStickerPng, mime: 'image/png' };
        },
        imageLimits: { maxBytes: 1024, maxEdge: 64 },
        platformKind: 'telegram',
      },
    );
    useTelegramStickers(f.platform.platform);
    f.store.saveStickerSet('sticker_set', 'different-bot', chat, [
      {
        description: 'A cat waves.',
        emoji: '🐈',
        fileId: 'old-file',
        format: 'static',
        uniqueId: 'stable-sticker-id',
      },
    ]);
    const attachments = telegramAttachments({
      sticker: {
        file_id: 'new-file',
        file_unique_id: 'stable-sticker-id',
        set_name: 'Sticker_Set',
      },
    });
    await f.platform.emit(inbound('indexed', '', { attachments }));
    await f.gateway.idle();
    assert.equal(requests[0]?.images, undefined);
    assert.equal(downloads.length, 0);
    const indexed = requests[0]?.context.find(
      ({ message }) => message?.id === 'indexed',
    );
    assert.equal(
      indexed?.message?.attachments?.[0]?.description,
      'A cat waves.',
    );
    assert.equal(indexed?.message?.attachments?.[0]?.emoji, '🐈');

    await f.platform.emit(
      inbound('old', '', {
        chatKind: 'group',
        userId: 'member',
        attachments: attachments.map((attachment) => ({
          ...attachment,
          stickerId: undefined,
        })),
      }),
    );
    await f.platform.emit(
      inbound('reply', 'What does it look like?', {
        replyTo: { id: 'old', attachments },
      }),
    );
    await f.gateway.idle();
    assert.equal(requests[1]?.images, undefined);
    const reply = requests[1]?.context.find(
      ({ message }) => message?.id === 'reply',
    );
    assert.equal(
      reply?.message?.replyTo?.attachments?.[0]?.description,
      'A cat waves.',
    );
    assert.equal(downloads.length, 0);

    f.store.setStickerSetBlocked('sticker_set', true);
    await f.platform.emit(inbound('blocked', '', { attachments }));
    await f.gateway.idle();
    assert.equal(requests[2]?.images?.length, 1);
    const blocked = requests[2]?.context.find(
      ({ message }) => message?.id === 'blocked',
    );
    assert.equal(blocked?.message?.attachments?.[0]?.description, undefined);
    assert.deepEqual(downloads, ['new-file']);
    assert.equal(f.store.countStickerDescriptions(), 0);

    f.platform.platform.getStickerSet = async () => {
      throw new Error('Sticker set unavailable');
    };
    const fallback = telegramAttachments({
      sticker: {
        file_id: 'fallback-file',
        file_unique_id: 'fallback-id',
        set_name: 'Unavailable_Set',
      },
    });
    await f.platform.emit(
      inbound('missing-set', '', { attachments: fallback }),
    );
    await f.gateway.idle();
    assert.equal(requests[3]?.images?.length, 1);
    await until(t, () =>
      Boolean(f.store.getStickerDescription('telegram', 'fallback-id')),
    );
    await f.platform.emit(
      inbound('missing-set-again', '', { attachments: fallback }),
    );
    await f.gateway.idle();
    assert.equal(requests[4]?.images, undefined);
    const cached = requests[4]?.context.find(
      ({ message }) => message?.id === 'missing-set-again',
    );
    assert.equal(
      cached?.message?.attachments?.[0]?.description,
      'A smiling dog jumps.',
    );
    assert.deepEqual(downloads, ['new-file', 'fallback-file', 'fallback-file']);
  },
);

test('offers the first four album images once and removes explicitly downloaded images', async (t) => {
  if (spawnSync('ffmpeg', ['-version']).status !== 0) {
    t.skip('ffmpeg is unavailable on PATH');
    return;
  }
  const photo = execFileSync('ffmpeg', [
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=red:s=80x40',
    '-frames:v',
    '1',
    '-threads',
    '1',
    '-c:v',
    'png',
    '-f',
    'image2pipe',
    'pipe:1',
  ]);
  const requests: AgentRequest[] = [];
  const downloads: string[] = [];
  let explicitPath: string | undefined;
  const f = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      if (!request.resumeSessionId) {
        const tool = request.tools.find(
          ({ name }) => name === 'attachment.get',
        );
        assert.ok(tool);
        const saved = await getAttachment(tool, 'album-0', 5);
        assert.deepEqual(await readFile(saved.path), photo);
        explicitPath = saved.path;
      }
      yield { type: 'sessionId', sessionId: 'visual-session' };
      yield { type: 'text.final', text: 'pong' };
    },
    true,
    {
      imageLimits: { maxEdge: 16, maxBytes: 2_000 },
      downloadAttachment: async ({ fileId }) => {
        assert.ok(fileId);
        downloads.push(fileId);
        return { bytes: photo, mime: 'image/png' };
      },
    },
  );
  for (let i = 0; i < 6; i++) {
    await f.platform.emit(
      inbound(`album-${i}`, '', {
        albumId: 'photos',
        attachments: [{ index: 0, kind: 'image', fileId: `photo-${i}` }],
      }),
    );
  }
  await f.gateway.idle();
  assert.equal(requests.length, 1);
  assert.deepEqual(
    requests[0]?.images?.map(({ source }) => source?.index),
    [0, 1, 2, 3],
  );
  assert.deepEqual(
    requests[0]?.context
      .at(-1)
      ?.message?.attachments?.map(({ index }) => index),
    [0, 1, 2, 3, 4, 5],
  );
  assert.ok(
    requests[0]?.images?.every(
      ({ data }) => Buffer.from(data, 'base64').length < 2_000,
    ),
  );
  assert.ok(explicitPath);
  await assert.rejects(readFile(explicitPath), { code: 'ENOENT' });
  assert.ok(
    f.trace.recent.some(
      ({ name, durationMs }) => name === 'media.prepare' && durationMs > 0,
    ),
  );
  await f.platform.emit(
    inbound('next', 'Read the album', { replyTo: { id: 'album-0' } }),
  );
  await f.gateway.idle();
  assert.equal(requests.length, 2);
  assert.equal(requests[1]?.resumeSessionId, 'visual-session');
  assert.equal(requests[1]?.images, undefined);
  assert.deepEqual(downloads, [
    'photo-0',
    'photo-1',
    'photo-2',
    'photo-3',
    'photo-5',
  ]);

  await f.platform.emit(
    inbound('fresh', '', {
      attachments: [{ index: 0, kind: 'image', fileId: 'fresh-photo' }],
    }),
  );
  await f.gateway.idle();
  assert.equal(requests[2]?.resumeSessionId, 'visual-session');
  assert.deepEqual(
    requests[2]?.images?.map(({ source }) => source),
    [{ messageId: 'fresh', index: 0 }],
  );
});

/** Hide host ffmpeg from the gateway for the rest of the test. */
async function withoutFfmpeg(t: TestContext) {
  const path = process.env.PATH;
  const empty = await mkdtemp(join(tmpdir(), 'no-ffmpeg-'));
  process.env.PATH = empty;
  t.after(async () => {
    process.env.PATH = path;
    await rm(empty, { recursive: true });
  });
}

/** A JPEG holding only the frame header that carries its size. */
function jpegHeader(width: number, height: number) {
  const frame = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0, 0, 0, 0, 0x03, 1, 0x22, 0, 2,
    0x11, 1, 3, 0x11, 1, 0xff, 0xd9,
  ]);
  frame.writeUInt16BE(height, 7);
  frame.writeUInt16BE(width, 9);
  return frame;
}

test('without ffmpeg, JPEG and PNG originals within the limits reach the agent', async (t) => {
  const requests: AgentRequest[] = [];
  const jpeg = jpegHeader(16, 8);
  const f = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      yield { type: 'text.final', text: 'pong' };
    },
    true,
    {
      imageLimits: { maxEdge: 16, maxBytes: 2_000 },
      downloadAttachment: async ({ fileId }) =>
        fileId === 'jpeg'
          ? // The declared type does not decide the format.
            { bytes: jpeg, mime: 'image/png' }
          : { bytes: staticStickerPng, mime: 'application/octet-stream' },
    },
  );
  await withoutFfmpeg(t);
  await f.platform.emit(
    inbound('photos', 'What are these?', {
      attachments: [
        { index: 0, kind: 'image', fileId: 'jpeg' },
        { index: 1, kind: 'image', fileId: 'png' },
      ],
    }),
  );
  await f.gateway.idle();
  assert.deepEqual(requests[0]?.images, [
    {
      data: jpeg.toString('base64'),
      mime: 'image/jpeg',
      source: { messageId: 'photos', index: 0 },
    },
    {
      data: staticStickerPng.toString('base64'),
      mime: 'image/png',
      source: { messageId: 'photos', index: 1 },
    },
  ]);
  assert.doesNotMatch(JSON.stringify(requests[0]?.context), /ffmpeg/);
});

for (const [locale, notice] of [
  [
    'en',
    '2 images were not converted because host ffmpeg is missing, so you cannot see them: message photos attachment 1, message photos attachment 2.',
  ],
  [
    'zh-TW',
    '有 2 張圖片因為主機缺 ffmpeg 而未轉換，你看不到：訊息 photos 的第 1 個附件、訊息 photos 的第 2 個附件。',
  ],
] as const)
  test(`without ffmpeg, images that need conversion are named in one ${locale} notice`, async (t) => {
    const requests: AgentRequest[] = [];
    const webp = Buffer.from('RIFF\0\0\0\0WEBPVP8X', 'latin1');
    const f = await fixture(
      t,
      async function* (request) {
        requests.push(request);
        yield { type: 'text.final', text: 'pong' };
      },
      true,
      {
        locale,
        imageLimits: { maxEdge: 16, maxBytes: 2_000 },
        downloadAttachment: async ({ fileId }) => ({
          bytes:
            fileId === 'webp'
              ? webp
              : fileId === 'large'
                ? jpegHeader(32, 8)
                : staticStickerPng,
          mime: 'image/jpeg',
        }),
      },
    );
    await withoutFfmpeg(t);
    await f.platform.emit(
      inbound('photos', 'What are these?', {
        attachments: [
          { index: 0, kind: 'image', fileId: 'webp' },
          { index: 1, kind: 'image', fileId: 'large' },
          { index: 2, kind: 'image', fileId: 'small' },
        ],
      }),
    );
    await f.gateway.idle();
    assert.deepEqual(
      requests[0]?.images?.map(({ source }) => source),
      [{ messageId: 'photos', index: 2 }],
    );
    const notices = requests[0]!.context.filter(({ content }) =>
      content.includes('ffmpeg'),
    );
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.source, 'system');
    assert.equal(notices[0]?.trust, 'trusted');
    assert.ok(notices[0]?.content.startsWith(notice), notices[0]?.content);
  });

test('send tools require advertised capabilities and keep files and reactions in the current conversation', async (t) => {
  const offered: string[][] = [];
  let uploads = 0;
  const f = await fixture(
    t,
    async function* (request) {
      offered.push(
        request.tools
          .map(({ name }) => name)
          .filter((name) => name.startsWith('send.')),
      );
      if (offered.length === 1) {
        yield { type: 'text.final', text: 'no media' };
        return;
      }
      const file = request.tools.find(({ name }) => name === 'send.file');
      const reaction = request.tools.find(
        ({ name }) => name === 'send.reaction',
      );
      assert.ok(file && reaction);
      const path = join(request.workdir, 'note.txt');
      await writeFile(path, 'report');
      await writeFile(join(request.workdir, 'large.txt'), Buffer.alloc(17));
      await symlink('/dev/null', join(request.workdir, 'outside'));
      await assert.rejects(
        file.run({ items: [{ path: 'outside' }] }),
        /accessible chat workspace/,
      );
      await assert.rejects(
        file.run({ items: [{ path: 'https://example.test/file' }] }),
        /accessible chat workspace/,
      );
      await assert.rejects(
        file.run({ items: [{ path: 'large.txt' }] }),
        /size limit/,
      );
      await assert.rejects(
        file.run({
          items: [{ path, attachment: { messageId: 'source', index: 0 } }],
        }),
        /Invalid tool arguments/,
      );
      await assert.rejects(file.run({ path }), /Invalid tool arguments/);
      await assert.rejects(
        file.run({
          items: [{ attachment: { messageId: 'foreign', index: 0 } }],
        }),
        /not found in this conversation/,
      );
      await assert.rejects(
        reaction.run({ emoji: '👍', messageId: 'foreign' }),
        /unavailable in this conversation/,
      );
      assert.deepEqual(
        await reaction.run({ emoji: '👍' }, undefined, 'reaction'),
        { messageId: 'source' },
      );
      assert.deepEqual(
        await file.run(
          {
            items: [
              { path },
              { attachment: { messageId: 'foreign', index: 0 } },
              { attachment: { messageId: 'source', index: 0 } },
            ],
          },
          undefined,
          'batch',
        ),
        {
          items: [
            { messageId: 'upload-1', messageIds: ['upload-1'] },
            { error: 'Attachment not found in this conversation' },
            { messageId: 'upload-2', messageIds: ['upload-2'] },
          ],
        },
      );
      yield { type: 'text.final', text: 'Here is the report.' };
    },
    true,
    {
      downloadAttachment: async ({ fileId }, _signal, limit) => {
        assert.equal(fileId, 'attachment-in-this-topic');
        assert.equal(limit, 16);
        return { bytes: Buffer.from('report'), mime: 'text/plain' };
      },
    },
  );
  const platform = f.platform.platform;
  platform.sendFile = async ({ chatId, threadId, replyTo, file }) => {
    assert.deepEqual(
      { chatId, threadId, replyTo },
      { chatId: chat.chatId, threadId: '17', replyTo: 'source' },
    );
    assert.equal(file.name, 'note.txt');
    assert.equal(Buffer.from(file.bytes).toString(), 'report');
    return { messageId: 'upload-' + ++uploads };
  };
  platform.sendReaction = async ({ chatId, threadId, messageId, emoji }) => {
    assert.deepEqual(
      { chatId, threadId, messageId, emoji },
      { chatId: chat.chatId, threadId: '17', messageId: 'source', emoji: '👍' },
    );
  };
  await f.platform.emit(inbound('capabilities', 'Which tools are offered?'));
  await f.gateway.idle();
  assert.deepEqual(offered, [['send.message']]);
  platform.capabilities.files = { maxBytes: 16 };
  platform.capabilities.reactions = true;
  const attachment = {
    index: 0,
    kind: 'file',
    name: 'note.txt',
    size: 6,
  } as const;
  await f.platform.emit(
    inbound('foreign', '', {
      userId: 'other',
      chatId: 'elsewhere',
      attachments: [{ ...attachment, fileId: 'foreign-file' }],
    }),
  );
  await f.platform.emit(
    inbound('source', 'Send this report', {
      threadId: '17',
      attachments: [{ ...attachment, fileId: 'attachment-in-this-topic' }],
    }),
  );
  await f.gateway.idle();
  assert.deepEqual(offered[1], ['send.message', 'send.reaction', 'send.file']);
  const thread = { ...chat, chatId: chat.chatId + '_17' };
  const task = f.store.listChatTasks(thread)[0]!;
  assert.equal(task.status, 'sent');
  const calls = f.store.taskToolCalls([task.id]);
  assert.equal(calls.length, 9);
  const result = (callId: string) => {
    const call = calls.find((call) => call.callId === callId);
    assert.equal(call?.status, 'ok');
    return JSON.parse(call.result!) as Record<string, unknown>;
  };
  assert.equal(result('reaction').messageId, 'source');
  assert.deepEqual(
    (result('batch').items as { messageId?: string }[]).map(
      ({ messageId }) => messageId,
    ),
    ['upload-1', undefined, 'upload-2'],
  );
  assert.deepEqual(
    f.store
      .getTaskExecution(task.id)
      ?.outcome.delivery?.parts.map(({ messageId }) => messageId),
    ['source', 'upload-1', 'upload-2', 'bot-2'],
  );
  assert.equal(f.store.getMessage(thread, 'upload-1')?.replyTo, 'source');
  assert.equal(f.platform.sent.at(-1)?.text, 'Here is the report.');
});

test('batch tools bound parallel work, trace item causes, and flag deliveries that may have gone through', async (t) => {
  let active = 0;
  let peak = 0;
  const downloads: string[] = [];
  const results: Record<string, unknown> = {};
  const f = await fixture(
    t,
    async function* (request) {
      const get = request.tools.find(({ name }) => name === 'attachment.get')!;
      const file = request.tools.find(({ name }) => name === 'send.file')!;
      const items = [0, 1, 2, 3, 4, 5].map((index) => ({
        messageId: 'source',
        index,
      }));
      results.get = await get.run({ items });
      results.getPeak = peak;
      peak = 0;
      downloads.length = 0;
      results.file = await file.run({
        items: [0, 1, 2].map((index) => ({
          attachment: { messageId: 'source', index },
        })),
      });
      results.filePeak = peak;
      yield { type: 'text.final', text: 'NO_REPLY: done' };
    },
    true,
    {
      downloadAttachment: async ({ fileId }) => {
        downloads.push(fileId!);
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        active--;
        if (fileId === 'file-1')
          throw new Error(
            'EACCES: permission denied https://files.example.test/a?token=private-query',
          );
        return { bytes: Buffer.from(fileId!), mime: 'text/plain' };
      },
    },
  );
  const { platform } = f.platform;
  platform.capabilities.files = { maxBytes: 64 };
  platform.sendFile = async ({ file }) => {
    if (Buffer.from(file.bytes).toString() === 'file-2')
      // A non-retryable adapter error may hide a delivery that went through.
      throw new Error('socket hang up');
    // The next item is prepared while this one is delivered.
    await new Promise((resolve) => setTimeout(resolve, 30));
    return { messageId: 'sent-' + Buffer.from(file.bytes).toString() };
  };
  await f.platform.emit(
    inbound('source', 'Fetch and resend these', {
      attachments: [0, 1, 2, 3, 4, 5].map((index) => ({
        index,
        kind: 'file',
        name: `note-${index}.txt`,
        size: 6,
        fileId: `file-${index}`,
      })),
    }),
  );
  await f.gateway.idle();
  await f.trace.flush();
  const got = results.get as { items: { error?: string }[] };
  assert.deepEqual(
    got.items.map(({ error }) => error),
    [
      undefined,
      // The model sees the cause with secrets redacted, but not the stack.
      'Attachment download failed — caused by: EACCES: permission denied https://files.example.test/a?token=[redacted]',
      undefined,
      undefined,
      undefined,
      undefined,
    ],
  );
  // Downloads run in parallel, but never more than three at once.
  assert.equal(results.getPeak, 3);
  assert.deepEqual(results.file, {
    items: [
      { messageId: 'sent-file-0', messageIds: ['sent-file-0'] },
      {
        error:
          'Could not prepare this item — caused by: EACCES: permission denied https://files.example.test/a?token=[redacted]',
      },
      {
        error:
          'Delivery status unknown; check the chat before resending — caused by: socket hang up',
      },
    ],
  });
  // Preparation runs one item ahead of delivery, not all items at once.
  assert.equal(results.filePeak, 1);
  const [task] = f.store.listChatTasks(chat);
  const spans = f.store
    .taskTrace(task!.id)
    .filter(({ name }) => name === 'tool.item_failed');
  // The trace keeps the full error with its stack; its first line names the cause.
  for (const { attrs } of spans) assert.match(String(attrs.error), /\n\s+at /u);
  const failures = spans.map(({ attrs, status }) => ({
    status,
    tool: attrs.tool,
    item: attrs.item,
    error: String(attrs.error).split('\n')[0],
  }));
  assert.deepEqual(failures, [
    {
      status: 'error',
      tool: 'attachment.get',
      item: 1,
      error: 'Error: EACCES: permission denied https://files.example.test/a',
    },
    {
      status: 'error',
      tool: 'send.file',
      item: 1,
      error: 'Error: EACCES: permission denied https://files.example.test/a',
    },
    {
      status: 'error',
      tool: 'send.file',
      item: 2,
      error: 'Error: socket hang up',
    },
  ]);
  assert.doesNotMatch(
    JSON.stringify(f.store.taskTrace(task!.id)),
    /private-query/,
  );
});

const webPng = Buffer.from('89504e470d0a1a0a', 'hex');

test('send.image maps sandbox paths and enforces chat workspace file checks', async (t) => {
  const uploaded: string[] = [];
  const f = await fixture(
    t,
    async function* (request) {
      const image = request.tools.find(({ name }) => name === 'send.image');
      assert.ok(image);
      assert.match(image.description, /absolute path under \/workspace\//);
      await writeFile(join(request.workdir, 'a.png'), webPng);
      await writeFile(join(request.workdir, 'relative.png'), webPng);
      await writeFile(join(request.workdir, '.env'), 'test fixture');
      await mkdir(join(request.workdir, '.config'), { recursive: true });
      await writeFile(join(request.workdir, '.config', 'settings.json'), '{}');
      await writeFile(join(request.workdir, 'large.png'), Buffer.alloc(17));
      await symlink('a.png', join(request.workdir, 'link.png'));

      await image.run({ path: '/workspace/a.png' });
      await image.run({ path: 'relative.png' });
      for (const path of [
        '/workspace',
        '/workspace/../etc/passwd',
        '/workspace/.env',
        '/workspace/.config/settings.json',
        '/workspace/link.png',
        '/workspace-other/a.png',
        '/references/a.png',
      ])
        await assert.rejects(image.run({ path }), /accessible chat workspace/);
      await assert.rejects(
        image.run({ path: '/workspace/large.png' }),
        /size limit/,
      );
      yield { type: 'text.final', text: 'NO_REPLY: Images sent' };
    },
    true,
    {
      plugins: [{ name: 'test-exec', execBackends: [new LocalSandbox()] }],
    },
  );
  const { platform } = f.platform;
  platform.capabilities.images = { maxBytes: 16 };
  platform.sendImage = async ({ file }) => {
    assert.deepEqual(Buffer.from(file.bytes), webPng);
    assert.equal(file.mime, 'image/png');
    uploaded.push(file.name);
    return { messageId: file.name };
  };
  await f.platform.emit(inbound('source', 'Send the workspace images'));
  await f.gateway.idle();
  assert.equal(f.store.listChatTasks(chat)[0]?.status, 'sent');
  assert.deepEqual(uploaded, ['a.png', 'relative.png']);
});

test('send.audio validates sources, encodes voice and music, and records delivery', async (t) => {
  if (spawnSync('ffmpeg', ['-version']).status !== 0) {
    t.skip('ffmpeg is unavailable on PATH');
    return;
  }
  const wav = execFileSync('ffmpeg', [
    '-loglevel',
    'error',
    '-filter_threads',
    '1',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=0.25',
    '-c:a',
    'pcm_s16le',
    '-f',
    'wav',
    'pipe:1',
  ]);
  const url = 'https://audio.example.test/web.wav?signature=private-audio';
  const uploads: string[] = [];
  const f = await fixture(
    t,
    async function* (request) {
      const audio = request.tools.find(({ name }) => name === 'send.audio');
      if (!audio) {
        yield { type: 'text.final', text: 'Audio unavailable' };
        return;
      }
      await assert.rejects(
        audio.run({ items: [{ music: true }] }),
        /Invalid tool arguments/,
      );
      await assert.rejects(
        audio.run({ items: [{ url, path: 'local.wav' }] }),
        /Invalid tool arguments/,
      );
      await assert.rejects(audio.run({ url }), /Invalid tool arguments/);
      await assert.rejects(
        audio.run({ items: [{ url: url.replace('https:', 'http:') }] }),
        /HTTPS audio URL/,
      );
      await writeFile(join(request.workdir, 'fake.wav'), webPng);
      await writeFile(join(request.workdir, 'local.wav'), wav);
      await assert.rejects(
        audio.run({ items: [{ path: 'fake.wav' }, { path: 'missing.wav' }] }),
        // Each item's error carries its cause, such as ffmpeg's error, but no stack.
        (error: Error) => {
          assert.match(
            error.message,
            /^fake\.wav: Could not decode and encode this audio with ffmpeg — caused by: ffmpeg could not decode or encode this media\nmissing\.wav: File is outside the accessible chat workspace or is unavailable$/,
          );
          return true;
        },
      );
      const sentAudio = (await audio.run({
        items: [
          { path: 'local.wav' },
          { path: 'fake.wav' },
          { attachment: { messageId: 'audio-source', index: 0 } },
        ],
      })) as { items: { error?: string; messageId?: string }[] };
      assert.deepEqual(
        sentAudio.items.map(({ messageId }) => messageId),
        ['local.ogg', undefined, 'attached.ogg'],
      );
      assert.match(sentAudio.items[1]!.error!, /decode and encode this audio/);
      await audio.run(
        { items: [{ url, music: true }] },
        undefined,
        'web-audio',
      );
      yield { type: 'text.final', text: 'NO_REPLY: Audio sent' };
    },
    true,
    {
      downloadAttachment: async () => ({ bytes: wav, mime: 'audio/wav' }),
      webImageNetwork: {
        connect: connectWebSocket,
        resolve: async () => ['93.184.216.34'],
        async request(target, { remoteAddress }, { accept }) {
          assert.equal(remoteAddress, '93.184.216.34');
          assert.equal(target.href, url);
          assert.match(accept, /audio/);
          return Object.assign(Readable.from([wav]), {
            statusCode: 200,
            headers: {},
          });
        },
      },
    },
  );
  const { platform, sent } = f.platform;
  platform.capabilities.audio = { maxBytes: wav.length, voice: true };
  await f.platform.emit(
    inbound('no-audio', 'Which media tools are available?'),
  );
  await f.gateway.idle();
  assert.equal(sent[0]?.text, 'Audio unavailable');

  platform.sendAudio = async ({
    file,
    replyTo,
    audioDurationMs,
    sourceUrl,
  }) => {
    const bytes = Buffer.from(file.bytes);
    assert.equal(replyTo, 'audio-source');
    assert.equal(sourceUrl, undefined);
    if (file.name === 'web.m4a') {
      assert.equal(file.mime, 'audio/mp4');
      assert.equal(bytes.toString('ascii', 4, 8), 'ftyp');
      assert.ok(bytes.includes('mp4a'));
      assert.ok(bytes.indexOf('moov') < bytes.indexOf('mdat'));
      assert.ok(audioDurationMs! >= 240 && audioDurationMs! <= 270);
    } else {
      assert.equal(file.mime, 'audio/ogg');
      assert.equal(bytes.toString('ascii', 0, 4), 'OggS');
      assert.ok(bytes.includes('OpusHead'));
    }
    uploads.push(file.name);
    return { messageId: file.name };
  };
  await f.platform.emit(
    inbound('audio-source', 'Send the audio', {
      attachments: [
        { index: 0, kind: 'audio', name: 'attached.wav', fileId: 'audio' },
      ],
    }),
  );
  await f.gateway.idle();
  await f.trace.flush();
  assert.equal(sent.length, 1);
  assert.deepEqual(uploads, ['local.ogg', 'attached.ogg', 'web.m4a']);
  for (const name of uploads)
    assert.equal(f.store.getMessage(chat, name)?.text, '[audio]');
  const [task] = f.store.listChatTasks(chat);
  assert.equal(task?.status, 'sent');
  const call = f.store
    .taskToolCalls([task.id])
    .find(({ callId }) => callId === 'web-audio');
  assert.deepEqual(JSON.parse(call!.args!), {
    items: [{ url: 'https://audio.example.test/web.wav', music: true }],
  });
  assert.doesNotMatch(
    JSON.stringify(f.store.taskTrace(task.id)),
    /private-audio/,
  );
});

test('send.audio names the missing host ffmpeg in the item error', async (t) => {
  const empty = await mkdtemp(join(tmpdir(), 'tsugimori-no-ffmpeg-'));
  const path = process.env.PATH;
  process.env.PATH = empty;
  t.after(async () => {
    process.env.PATH = path;
    await rm(empty, { recursive: true, force: true });
  });
  for (const locale of ['en', 'zh-TW'] as const) {
    await t.test(locale, async (t) => {
      let error: string | undefined;
      const f = await fixture(
        t,
        async function* (request) {
          const audio = request.tools.find(
            ({ name }) => name === 'send.audio',
          )!;
          await writeFile(join(request.workdir, 'a.wav'), 'audio');
          error = await audio.run({ items: [{ path: 'a.wav' }] }).then(
            () => 'sent',
            (failure: Error) => failure.message,
          );
          yield { type: 'text.final', text: 'NO_REPLY: Audio failed' };
        },
        true,
        { locale },
      );
      const { platform } = f.platform;
      platform.capabilities.audio = { maxBytes: 1024, voice: true };
      platform.sendAudio = async () => assert.fail('Nothing is sent');
      await f.platform.emit(inbound('audio-source', 'Send the audio'));
      await f.gateway.idle();
      assert.equal(
        error,
        `${systemMessages(locale).hostPrograms.conversionNeeded('ffmpeg')} — caused by: Host ffmpeg is missing from PATH`,
      );
    });
  }
});

test('sticker.search notes that new stickers stay unindexed without host ffmpeg', async (t) => {
  const empty = await mkdtemp(join(tmpdir(), 'tsugimori-no-ffmpeg-'));
  const path = process.env.PATH;
  process.env.PATH = empty;
  t.after(async () => {
    process.env.PATH = path;
    await rm(empty, { recursive: true, force: true });
  });
  for (const locale of ['en', 'zh-TW'] as const) {
    await t.test(locale, async (t) => {
      let result: unknown;
      const f = await fixture(
        t,
        async function* (request) {
          const search = request.tools.find(
            ({ name }) => name === 'sticker.search',
          )!;
          result = await search.run({ query: 'happy' });
          yield { type: 'text.final', text: 'NO_REPLY: Searched' };
        },
        true,
        { locale },
      );
      f.platform.platform.capabilities.stickers = true;
      f.platform.platform.getStickerSet = async () => [];
      await f.platform.emit(inbound('sticker-source', 'Send a sticker'));
      await f.gateway.idle();
      assert.deepEqual(result, {
        stickers: [],
        note: systemMessages(locale).hostPrograms.stickerIndex,
      });
    });
  }
});

const webImageUrl =
  'https://images.example.test/a%20picture.png?signature=private-value';
const redirectImageUrl =
  'https://images.example.test/redirect?signature=private-redirect';

function webImages(requests: string[]): WebImageNetwork {
  return {
    connect: connectWebSocket,
    async resolve(host) {
      assert.equal(host, 'images.example.test');
      return ['93.184.216.34'];
    },
    async request(url, { remoteAddress }) {
      assert.equal(remoteAddress, '93.184.216.34');
      requests.push(url.href);
      if (url.pathname === '/redirect')
        return Object.assign(Readable.from([]), {
          statusCode: 302,
          headers: { location: webImageUrl },
        });
      return Object.assign(Readable.from([webPng]), {
        statusCode: url.pathname === '/missing.png' ? 404 : 200,
        headers: {},
      });
    },
  };
}

test('send.image provides the redirected URL only for web sources and omits queries from tool details', async (t) => {
  const requests: string[] = [];
  const f = await fixture(
    t,
    async function* (request) {
      const image = request.tools.find(({ name }) => name === 'send.image');
      assert.ok(image);
      await assert.rejects(image.run({}), /Invalid tool arguments/);
      await assert.rejects(
        image.run({ url: webImageUrl, path: 'image.png' }),
        /Invalid tool arguments/,
      );
      await assert.rejects(
        image.run({
          url: webImageUrl,
          attachment: { messageId: 'source', index: 0 },
        }),
        /Invalid tool arguments/,
      );
      await assert.rejects(
        image.run({ path: webImageUrl }),
        /accessible chat workspace/,
      );
      assert.deepEqual(
        await image.run({ url: redirectImageUrl }, undefined, 'web-image'),
        {
          messageId: 'a_picture.png',
          messageIds: ['a_picture.png'],
        },
      );
      await writeFile(join(request.workdir, 'local.png'), webPng);
      await assert.rejects(
        image.run({ path: '/workspace/local.png' }),
        /accessible chat workspace/,
      );
      await image.run({ path: 'local.png' });
      await image.run({ attachment: { messageId: 'source', index: 0 } });
      yield { type: 'text.final', text: 'NO_REPLY: Image sent' };
    },
    true,
    {
      downloadAttachment: async () => ({ bytes: webPng, mime: 'image/png' }),
      webImageNetwork: webImages(requests),
    },
  );
  const { platform, sent } = f.platform;
  platform.capabilities.images = { maxBytes: webPng.length };
  platform.sendImage = async (media) => {
    const { file, replyTo, sourceUrl } = media;
    assert.deepEqual(Buffer.from(file.bytes), webPng);
    assert.equal(file.mime, 'image/png');
    assert.equal(replyTo, 'source');
    if (file.name === 'a_picture.png') assert.equal(sourceUrl, webImageUrl);
    else assert.ok(!('sourceUrl' in media));
    return { messageId: file.name };
  };
  await f.platform.emit(
    inbound('source', 'Send the images', {
      attachments: [
        { index: 0, kind: 'image', name: 'attached.png', fileId: 'photo' },
      ],
    }),
  );
  await f.gateway.idle();
  await f.trace.flush();
  const [task] = f.store.listChatTasks(chat);
  assert.equal(task?.status, 'sent');
  assert.deepEqual(requests, [redirectImageUrl, webImageUrl]);
  assert.deepEqual(sent, []);
  for (const name of ['a_picture.png', 'local.png', 'attached.png'])
    assert.equal(f.store.getMessage(chat, name)?.text, '[image]');
  const calls = f.store.taskToolCalls([task.id]);
  assert.deepEqual(
    JSON.parse(calls.find(({ callId }) => callId === 'web-image')!.args!),
    {
      url: 'https://images.example.test/redirect',
    },
  );
  assert.doesNotMatch(
    JSON.stringify(f.store.taskTrace(task.id)),
    /private-(?:value|redirect)/,
  );
});

test('Telegram delivers image tool groups and final captions with all album receipts', async (t) => {
  let nextId = 100;
  const requests: string[] = [];
  const calls: { body: Record<string, unknown>; method: string }[] = [];
  const telegram = new TelegramAdapter(
    {
      async fetch(input, init) {
        const method = String(input).split('/').at(-1)!;
        const ok = (result: unknown) => Response.json({ ok: true, result });
        if (method === 'getMe') return ok({ id: 42, username: 'image_bot' });
        if (method === 'getUpdates')
          return delay(60_000, ok([]), { signal: init?.signal ?? undefined });
        const raw = init?.body;
        if (method === 'sendMessage') {
          assert.equal(typeof raw, 'string');
          calls.push({ method, body: JSON.parse(raw as string) });
        } else {
          assert.ok(raw instanceof FormData);
          const body = Object.fromEntries(raw);
          calls.push({ method, body });
          if (method === 'sendMediaGroup') {
            const albumId = `album-${nextId}`;
            const media = JSON.parse(String(body.media)) as unknown[];
            return ok(
              media.map(() => ({
                message_id: nextId++,
                media_group_id: albumId,
              })),
            );
          }
          assert.equal(method, 'sendPhoto');
        }
        return ok({ message_id: nextId++ });
      },
    },
    adapterId,
    '1:fake',
  );
  await telegram.start({ emit: async () => {} });
  t.after(() => telegram.stop());

  const pic = { url: webImageUrl };
  const long = 'A'.repeat(1025);
  const turns = [
    'reject invalid groups',
    'send explicit caption',
    'caption a queued photo',
    'caption Markdown images',
    'send long final text',
    'send long tool caption',
    'send queued photo without text',
  ];
  let round = 0;
  const f = await fixture(
    t,
    async function* (request) {
      const tool = request.tools.find(({ name }) => name === 'send.image')!;
      let text = 'NO_REPLY: Images handled';
      switch (turns[round++]) {
        case 'reject invalid groups':
          await assert.rejects(
            tool.run({ images: Array.from({ length: 11 }, () => pic) }),
            /Invalid tool arguments/,
          );
          assert.deepEqual(requests, []);
          await assert.rejects(
            tool.run({
              images: [pic, { path: 'missing.png' }],
              caption: 'Invalid album',
            }),
            /accessible chat workspace/,
          );
          assert.deepEqual(calls, []);
          break;
        case 'send explicit caption':
          assert.deepEqual(
            await tool.run(
              {
                images: [pic, pic, pic],
                caption:
                  '[Choose one](https://example.com/' + 'a'.repeat(1024) + ')',
              },
              undefined,
              'explicit-album',
            ),
            {
              messageId: '100',
              messageIds: ['100', '101', '102'],
            },
          );
          break;
        case 'caption a queued photo':
          assert.deepEqual(await tool.run(pic, undefined, 'queued-photo'), {
            queued: true,
          });
          assert.equal(calls.length, 1);
          text = '**Which photo do you prefer?**';
          break;
        case 'caption Markdown images':
          text = `One album\n\n![](${webImageUrl})\n![](${redirectImageUrl})`;
          break;
        case 'send long final text':
          await tool.run({ images: [pic, pic] }, undefined, 'queued-album');
          text = long;
          break;
        case 'send long tool caption':
          await tool.run({ ...pic, caption: long });
          break;
        case 'send queued photo without text':
          await tool.run(pic);
          break;
      }
      yield { type: 'text.final', text };
    },
    true,
    { webImageNetwork: webImages(requests) },
  );
  const { platform } = f.platform;
  platform.capabilities.images = telegram.capabilities.images;
  platform.send = telegram.send.bind(telegram);
  platform.sendImage = telegram.sendImage.bind(telegram);
  platform.sendImageGroup = telegram.sendImageGroup.bind(telegram);
  platform.imageCaptionLength = telegram.imageCaptionLength.bind(telegram);
  for (const [index, text] of turns.entries()) {
    await f.platform.emit(
      inbound(String(index + 1), index === 2 ? `/incognito ${text}` : text, {
        threadId: '17',
      }),
    );
    await f.gateway.idle();
  }

  assert.deepEqual(
    calls.map(({ method }) => method),
    [
      'sendMediaGroup',
      'sendPhoto',
      'sendMediaGroup',
      'sendMediaGroup',
      'sendMessage',
      'sendPhoto',
      'sendMessage',
      'sendPhoto',
    ],
  );
  const albums = calls
    .filter(({ method }) => method === 'sendMediaGroup')
    .map(
      ({ body }) => JSON.parse(String(body.media)) as { caption?: string }[],
    );
  assert.deepEqual(
    albums.map((album) => album.map(({ caption }) => caption)),
    [
      ['Choose one', undefined, undefined],
      ['One album', undefined],
      [undefined, undefined],
    ],
  );
  assert.equal(calls[1]?.body.caption, 'Which photo do you prefer?');
  assert.equal(calls[1]?.body.message_thread_id, '17');
  assert.equal(
    JSON.parse(String(calls[1]?.body.reply_parameters)).message_id,
    3,
  );
  assert.equal(calls[4]?.body.text, long);
  assert.equal(calls[5]?.body.caption, undefined);
  assert.equal(calls[6]?.body.text, long);
  assert.equal(calls[7]?.body.caption, undefined);

  const thread = { ...chat, chatId: `${chat.chatId}_17` };
  const tasks = f.store.listChatTasks(thread);
  assert.equal(tasks.length, turns.length);
  for (const task of tasks)
    assert.equal(
      task.status,
      task.sourceMessageId === '1' ? 'completed' : 'sent',
    );
  assert.deepEqual(
    f.store
      .messageAlbum(thread, 'album-100', '')
      .map(({ messageId, text, replyTo, threadId }) => [
        messageId,
        text,
        replyTo,
        threadId,
      ]),
    [
      ['100', 'Choose one', '2', '17'],
      ['101', '[image]', '2', '17'],
      ['102', '[image]', '2', '17'],
    ],
  );
  assert.equal(
    f.store.getMessage(thread, '103')?.text,
    'Which photo do you prefer?',
  );
  assert.equal(
    f.store.getMessage(thread, '103')?.incognitoId,
    f.store.getMessage(thread, '3')?.seq,
  );
  assert.equal(f.store.getMessage(thread, '104')?.text, 'One album');
  for (const [sourceId, ids] of [
    ['2', ['100', '101', '102']],
    ['3', ['103']],
    ['4', ['104', '105']],
    ['5', ['106', '107', '108']],
  ] as const) {
    const task = tasks.find(
      ({ sourceMessageId }) => sourceMessageId === sourceId,
    )!;
    assert.deepEqual(
      f.store
        .getTaskExecution(task.id)
        ?.outcome.delivery?.parts.map(({ messageId }) => messageId),
      ids,
    );
  }
  for (const [callId, ids] of [
    ['explicit-album', ['100', '101', '102']],
    ['queued-photo', ['103']],
    ['queued-album', ['106', '107']],
  ] as const) {
    const call = f.store
      .taskToolCalls(tasks.map(({ id }) => id))
      .find((call) => call.callId === callId);
    assert.equal(call?.status, 'ok');
    assert.deepEqual(JSON.parse(call.result!).messageIds, ids);
    assert.doesNotMatch(call.args!, /private-value/);
  }
});

test('final replies send web images before separate text, retain failed URLs, and preserve code', async (t) => {
  const missing = 'http://images.example.test/missing.png?signature=keep';
  const second = 'http://images.example.test/second.png';
  const fenced = '```markdown\n![example](' + webImageUrl + ')\n\n\n```';
  const inSpan = '\`\`![example](' + missing + ')\`\`';
  const escaped = '\\![escaped](' + missing + ')';
  const indented = '    ![indented](' + second + ')';
  const code = [fenced, inSpan, escaped, indented].join('\n\n');
  const replies = [
    'First\n\n![alt](' + webImageUrl + ')\n\nLast\n![second](' + second + ')',
    '![alt](' + webImageUrl + ')\n',
    '![missing](' + missing + ')',
    code + '\n\n![](' + second + ')',
  ];
  const requests: string[] = [];
  const events: string[] = [];
  let round = 0;
  let uploaded = 0;
  const f = await fixture(
    t,
    async function* () {
      yield { type: 'text.final', text: replies[round++]! };
    },
    true,
    { webImageNetwork: webImages(requests) },
  );
  const { platform } = f.platform;
  const send = platform.send.bind(platform);
  platform.capabilities.images = { maxBytes: webPng.length };
  platform.send = (message) => {
    events.push(message.text);
    return send(message);
  };
  platform.sendImage = async ({ file, sourceUrl }) => {
    assert.equal(sourceUrl, file.name === 'second.png' ? second : webImageUrl);
    events.push(file.name);
    return { messageId: 'image-' + ++uploaded };
  };
  for (let i = 0; i < replies.length; i++) {
    await f.platform.emit(inbound('web-' + i, 'Show me a web image'));
    await f.gateway.idle();
  }
  await f.trace.flush();
  assert.deepEqual(events, [
    'a_picture.png',
    'second.png',
    'First\n\nLast',
    'a_picture.png',
    missing,
    'second.png',
    code,
  ]);
  assert.deepEqual(requests, [
    webImageUrl,
    second,
    webImageUrl,
    missing,
    second,
  ]);
  const tasks = f.store.listChatTasks(chat);
  for (const task of tasks) assert.equal(task.status, 'sent');
  const firstTask = tasks.find(
    ({ sourceMessageId }) => sourceMessageId === 'web-0',
  )!;
  assert.deepEqual(
    f.store
      .getTaskExecution(firstTask.id)
      ?.outcome.delivery?.parts.map(({ messageId }) => messageId),
    ['image-1', 'image-2', 'bot-1'],
  );
  assert.equal(f.store.getMessage(chat, 'image-3')?.text, '[image]');
  assert.equal(
    f.store
      .taskTrace(firstTask.id)
      .filter(({ name }) => name === 'outbound.send_media').length,
    2,
  );
  assert.doesNotMatch(
    JSON.stringify(f.store.taskTrace(firstTask.id)),
    /private-value/,
  );
});

test(
  'stop cancels an image-only final reply while it waits for the outbound limiter',
  { timeout: 5_000 },
  async (t) => {
    const readyToSend = Promise.withResolvers<void>();
    let uploads = 0;
    const deleted: string[] = [];
    const f = await fixture(
      t,
      async function* (request) {
        await request.tools
          .find(({ name }) => name === 'send.progress')!
          .run({ text: 'Working' });
        yield { type: 'text.final', text: `![](${webImageUrl})` };
      },
      true,
      {
        webImageNetwork: webImages([]),
        plugins: [
          {
            name: 'observe-final-image',
            hooks: {
              'outbound.before': {
                mode: 'sync',
                timeoutMs: 1000,
                run({ message }) {
                  if (message.text === '[image]') readyToSend.resolve();
                },
              },
            },
          },
        ],
      },
    );
    const { platform } = f.platform;
    platform.capabilities.outboundRate = { minIntervalMs: 500 };
    platform.capabilities.images = { maxBytes: webPng.length };
    platform.editMessage = async () => {};
    platform.deleteMessage = async ({ messageId }) => {
      deleted.push(messageId);
    };
    platform.sendImage = async () => {
      uploads++;
      return { messageId: 'image' };
    };
    await f.platform.emit(inbound('source', 'Share a picture'));
    await readyToSend.promise;
    await setImmediate();
    assert.equal(f.store.listChatTasks(chat)[0]?.status, 'running');
    await f.platform.emit(inbound('stop', '/stop'));
    await f.gateway.idle();
    assert.equal(f.store.listChatTasks(chat)[0]?.status, 'cancelled');
    assert.equal(uploads, 0);
    assert.deepEqual(deleted, ['bot-1']);
  },
);

test('final web images use the same outbound batch as queued and final text', async (t) => {
  const requests: string[] = [];
  let round = 0;
  const f = await fixture(
    t,
    async function* (request) {
      if (round === 0)
        await request.tools
          .find(({ name }) => name === 'send.message')!
          .run({ text: 'Here you go' });
      yield {
        type: 'text.final',
        text:
          (round++ === 0 ? 'An image\n\n' : '') +
          '![](' +
          redirectImageUrl +
          ')',
      };
    },
    true,
    { outboundPush: 'metered', webImageNetwork: webImages(requests) },
  );
  const { platform } = f.platform;
  platform.capabilities.images = { maxBytes: webPng.length, queued: true };
  platform.sendImage = async ({ replyTo, sourceUrl }) => {
    assert.equal(sourceUrl, webImageUrl);
    return { queued: true, id: 'handle-' + replyTo };
  };
  const send = platform.send.bind(platform);
  const batches: string[][] = [];
  platform.send = async (message, options) => {
    const [handle] = options?.media ?? [];
    assert.equal(handle?.id, 'handle-' + message.replyTo);
    if (message.replyTo === 'with-text')
      assert.deepEqual(options?.parts, [
        { text: 'Here you go' },
        { text: 'An image' },
        { media: handle },
      ]);
    const imageId = 'image-' + message.replyTo;
    const parts = [];
    const content = options?.parts ?? [{ media: handle! }];
    for (const part of content) {
      if ('text' in part)
        parts.push({
          messageId: (await send({ ...message, text: part.text })).messageId,
          text: part.text,
        });
      else
        parts.push({
          messageId: imageId,
          mediaId: part.media.id,
          text: '[image]',
        });
    }
    batches.push(parts.map(({ text }) => text));
    return { messageId: parts[0]!.messageId, parts };
  };
  await f.platform.emit(inbound('with-text', 'Share a picture'));
  await f.gateway.idle();
  await f.platform.emit(inbound('image-only', 'Share just the picture'));
  await f.gateway.idle();
  assert.deepEqual(batches, [
    ['Here you go', 'An image', '[image]'],
    ['[image]'],
  ]);
  assert.deepEqual(requests, [
    redirectImageUrl,
    webImageUrl,
    redirectImageUrl,
    webImageUrl,
  ]);
  assert.equal(f.store.getMessage(chat, 'image-image-only')?.text, '[image]');
  assert.ok(
    f.store.listChatTasks(chat).every(({ status }) => status === 'sent'),
  );
});

test('LINE batches send.image uploads followed by the caption bubble', async (t) => {
  const f = await fixture(
    t,
    async function* (request) {
      const tool = request.tools.find(({ name }) => name === 'send.image')!;
      assert.deepEqual(
        await tool.run(
          {
            images: [{ url: webImageUrl }, { url: redirectImageUrl }],
            caption: 'Which picture?',
          },
          undefined,
          'line-album',
        ),
        { queued: true },
      );
      yield { type: 'text.final', text: 'NO_REPLY: Caption queued' };
    },
    true,
    { outboundPush: 'metered', webImageNetwork: webImages([]) },
  );
  const { platform } = f.platform;
  platform.capabilities.images = {
    maxBytes: webPng.length,
    maxGroup: 4,
    queued: true,
  };
  let nextId = 0;
  platform.sendImage = async ({ caption }) => {
    assert.equal(caption, undefined);
    return { id: `line-${++nextId}`, queued: true };
  };
  let batches = 0;
  platform.send = async (message, options) => {
    batches++;
    assert.equal(message.text, 'Which picture?');
    assert.equal(options?.singleReply, true);
    const media = options?.media;
    assert.deepEqual(
      media?.map(({ id }) => id),
      ['line-1', 'line-2'],
    );
    assert.deepEqual(options?.parts, [
      { media: media?.[0] },
      { media: media?.[1] },
      { text: 'Which picture?' },
    ]);
    return {
      messageId: 'image-1',
      parts: [
        { messageId: 'image-1', mediaId: 'line-1', text: '[image]' },
        { messageId: 'image-2', mediaId: 'line-2', text: '[image]' },
        { messageId: 'caption', text: message.text },
      ],
    };
  };
  await f.platform.emit(inbound('source', 'Show me the pictures'));
  await f.gateway.idle();
  assert.equal(batches, 1);
  assert.equal(f.store.getMessage(chat, 'caption')?.text, 'Which picture?');
  const [task] = f.store.listChatTasks(chat);
  assert.equal(task?.status, 'sent');
  const call = f.store
    .taskToolCalls([task!.id])
    .find(({ callId }) => callId === 'line-album');
  assert.deepEqual(JSON.parse(call?.result ?? ''), {
    messageId: 'image-1',
    messageIds: ['image-1', 'image-2'],
  });
});

/** The per-item error when a send fails because host ffmpeg is missing. */
function ffmpegMissing(locale: 'en' | 'zh-TW') {
  return `${systemMessages(locale).hostPrograms.conversionNeeded('ffmpeg')} — caused by: Host ffmpeg is missing from PATH`;
}

test('queued send.image keeps the other images when one needs a missing host program', async (t) => {
  for (const locale of ['en', 'zh-TW'] as const) {
    await t.test(locale, async (t) => {
      const f = await fixture(
        t,
        async function* (request) {
          const tool = request.tools.find(({ name }) => name === 'send.image')!;
          assert.deepEqual(
            await tool.run({
              images: [
                { url: webImageUrl },
                { url: webImageUrl },
                { url: webImageUrl },
              ],
              caption: 'Pictures',
            }),
            {
              items: [
                { queued: true },
                { error: ffmpegMissing(locale) },
                {
                  queued: true,
                  note: systemMessages(locale).hostPrograms.previewDefault(
                    'ffmpeg',
                  ),
                },
              ],
            },
          );
          yield { type: 'text.final', text: 'NO_REPLY: Caption queued' };
        },
        true,
        { locale, outboundPush: 'metered', webImageNetwork: webImages([]) },
      );
      const { platform } = f.platform;
      platform.capabilities.images = {
        maxBytes: webPng.length,
        maxGroup: 4,
        queued: true,
      };
      let calls = 0;
      platform.sendImage = async () => {
        const id = `line-${++calls}`;
        if (calls === 2) throw new HostProgramMissing('ffmpeg');
        return calls === 3
          ? { id, missingProgram: 'ffmpeg', queued: true }
          : { id, queued: true };
      };
      const batches: (string[] | undefined)[] = [];
      platform.send = async (message, options) => {
        const media = options?.media;
        batches.push(media?.map(({ id }) => id));
        return {
          messageId: 'image-1',
          parts: [{ messageId: 'image-1', text: message.text }],
        };
      };
      await f.platform.emit(inbound('source', 'Show me the pictures'));
      await f.gateway.idle();
      assert.deepEqual(batches, [['line-1', 'line-3']]);
      assert.equal(f.store.listChatTasks(chat)[0]?.status, 'sent');
    });
  }
});

test('queued send.file names a missing host program and notes the default preview', async (t) => {
  for (const locale of ['en', 'zh-TW'] as const) {
    await t.test(locale, async (t) => {
      const f = await fixture(
        t,
        async function* (request) {
          const tool = request.tools.find(({ name }) => name === 'send.file')!;
          await writeFile(join(request.workdir, 'a.mp4'), 'first');
          await writeFile(join(request.workdir, 'b.mp4'), 'second');
          assert.deepEqual(
            await tool.run({ items: [{ path: 'a.mp4' }, { path: 'b.mp4' }] }),
            {
              items: [
                { error: ffmpegMissing(locale) },
                {
                  queued: true,
                  note: systemMessages(locale).hostPrograms.previewDefault(
                    'ffmpeg',
                  ),
                },
              ],
            },
          );
          yield { type: 'text.final', text: 'NO_REPLY: Files queued' };
        },
        true,
        { locale, outboundPush: 'metered' },
      );
      const { platform } = f.platform;
      platform.capabilities.files = { maxBytes: 16 };
      platform.sendFile = async ({ file }) => {
        if (file.name === 'a.mp4') throw new HostProgramMissing('ffmpeg');
        return {
          id: `line-${file.name}`,
          missingProgram: 'ffmpeg',
          queued: true,
        };
      };
      const batches: (string[] | undefined)[] = [];
      platform.send = async (_message, options) => {
        const media = options?.media;
        batches.push(media?.map(({ id }) => id));
        return {
          messageId: 'video-1',
          parts: (media ?? []).map(({ id }) => ({
            messageId: 'video-1',
            mediaId: id,
            text: '[file]',
          })),
        };
      };
      await f.platform.emit(inbound('source', 'Send both videos'));
      await f.gateway.idle();
      assert.deepEqual(batches, [['line-b.mp4']]);
      assert.equal(f.store.listChatTasks(chat)[0]?.status, 'sent');
    });
  }
});

test('queued send.file items go out in one reply batch and report per-item failures', async (t) => {
  const f = await fixture(
    t,
    async function* (request) {
      const tool = request.tools.find(({ name }) => name === 'send.file')!;
      await writeFile(join(request.workdir, 'a.mp4'), 'first');
      await writeFile(join(request.workdir, 'b.mp4'), 'second');
      assert.deepEqual(
        await tool.run(
          {
            items: [
              { path: 'a.mp4' },
              { path: 'missing.mp4' },
              { path: 'b.mp4' },
            ],
          },
          undefined,
          'line-files',
        ),
        {
          items: [
            { queued: true },
            {
              error:
                'File is outside the accessible chat workspace or is unavailable',
            },
            { queued: true },
          ],
        },
      );
      yield { type: 'text.final', text: 'NO_REPLY: Files queued' };
    },
    true,
    { outboundPush: 'metered' },
  );
  const { platform } = f.platform;
  platform.capabilities.files = { maxBytes: 16 };
  platform.sendFile = async ({ file }) => ({
    id: `line-${file.name}`,
    queued: true,
  });
  const batches: (string[] | undefined)[] = [];
  platform.send = async (_message, options) => {
    const media = options?.media;
    batches.push(media?.map(({ id }) => id));
    return {
      messageId: 'video-1',
      parts: (media ?? []).map(({ id }, index) => ({
        messageId: `video-${index + 1}`,
        mediaId: id,
        text: '[file]',
      })),
    };
  };
  await f.platform.emit(inbound('source', 'Send both videos'));
  await f.gateway.idle();
  assert.deepEqual(batches, [['line-a.mp4', 'line-b.mp4']]);
  const [task] = f.store.listChatTasks(chat);
  assert.equal(task?.status, 'sent');
  const call = f.store
    .taskToolCalls([task!.id])
    .find(({ callId }) => callId === 'line-files');
  assert.deepEqual(JSON.parse(call?.result ?? ''), {
    messageId: 'video-1',
    messageIds: ['video-1', 'video-2'],
  });
});

test('media-only rounds record queued IDs with their tool call and complete immediate sends without text', async (t) => {
  const f = await fixture(t, async function* (request) {
    const tool = request.tools.find(({ name }) => name === 'send.sticker')!;
    const source = request.context.findLast(
      ({ source }) => source === 'message',
    )?.content;
    await tool.run({ fileId: source }, undefined, 'sticker-call');
    yield { type: 'text.final', text: 'NO_REPLY: Sticker sent' };
  });
  const platform = f.platform.platform;
  const typing: AbortSignal[] = [];
  platform.typing = (_message, signal) => typing.push(signal);
  platform.capabilities.stickers = true;
  platform.sendSticker = async ({ fileId }) =>
    fileId === 'queued'
      ? { queued: true, id: 'queued-handle' }
      : { messageId: 'immediate-sticker' };
  const send = platform.send.bind(platform);
  platform.send = async (message, options) => {
    if (!options?.media?.length) return send(message);
    assert.equal(message.text, '');
    assert.equal(message.replyTo, 'queue-round');
    assert.deepEqual(
      options.media.map(({ id }) => id),
      ['queued-handle'],
    );
    return {
      messageId: 'queued-sticker',
      parts: [
        {
          messageId: 'queued-sticker',
          mediaId: 'queued-handle',
          text: '[sticker]',
        },
      ],
    };
  };
  await f.platform.emit(inbound('queue-round', 'queued'));
  await f.gateway.idle();
  await f.platform.emit(inbound('immediate-round', 'immediate'));
  await f.gateway.idle();
  await f.trace.flush();
  const tasks = f.store.listChatTasks(chat);
  assert.equal(tasks.length, 2);
  for (const [source, messageId] of [
    ['queue-round', 'queued-sticker'],
    ['immediate-round', 'immediate-sticker'],
  ]) {
    const task = tasks.find(
      ({ sourceMessageId }) => sourceMessageId === source,
    )!;
    assert.equal(task.status, 'sent');
    const execution = f.store.getTaskExecution(task.id);
    assert.equal(execution?.outcome.kind, 'delivered');
    assert.deepEqual(execution.outcome.delivery?.parts, [
      { messageId, ok: true },
    ]);
    assert.equal(
      f.store.taskTrace(task.id).some(({ name }) => name === 'outbound.silent'),
      false,
    );
    // Older tasks may already have the silent trace marker even though they sent media.
    f.trace.record('outbound.silent', { taskId: task.id, reply: 'silent' });
    await f.trace.flush();
    assert.equal((await f.gateway.admin.task(task.id))?.task.silent, false);
    assert.equal(
      f.gateway.admin.tasks({ limit: 10 }).find(({ id }) => id === task.id)
        ?.silent,
      false,
    );
    const [call] = f.store.taskToolCalls([task.id]);
    assert.equal(call?.name, 'send.sticker');
    assert.equal(call.status, 'ok');
    assert.equal(JSON.parse(call.result!).messageId, messageId);
  }
  assert.deepEqual(f.platform.sent, []);
  assert.equal(typing.length, 2);
  assert.ok(typing.every(({ aborted }) => aborted));
});

test(
  'sticker indexing deduplicates in the background, shares descriptions across chats and honors owner blocks',
  { timeout: 10000 },
  async (t) => {
    if (spawnSync('ffmpeg', ['-version']).status !== 0) {
      t.skip('ffmpeg is unavailable');
      return;
    }
    const modelStarted = Promise.withResolvers<void>();
    const allowIndex = Promise.withResolvers<void>();
    const chatStarted = Promise.withResolvers<void>();
    const setCalls: string[] = [];
    const searches: unknown[] = [];
    let modelCalls = 0;
    const bytes = execFileSync('ffmpeg', [
      '-loglevel',
      'error',
      '-filter_threads',
      '1',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=32x32',
      '-frames:v',
      '1',
      '-threads',
      '1',
      '-c:v',
      'png',
      '-f',
      'image2pipe',
      'pipe:1',
    ]);
    const f = await fixture(
      t,
      async function* (request) {
        if (request.purpose === 'sticker-index') {
          modelCalls++;
          assert.equal(request.model, 'test-cheap');
          assert.equal(request.thinking, 'low');
          assert.equal(request.tools.length, 0);
          assert.equal(request.images?.length, 1);
          assert.equal(request.images[0]?.mime, 'image/jpeg');
          assert.doesNotMatch(
            JSON.stringify(request.context),
            /private-origin/,
          );
          modelStarted.resolve();
          await allowIndex.promise;
          yield {
            type: 'usage',
            inputTokens: 24,
            outputTokens: 7,
            costUsd: 0.0001,
          };
          yield {
            type: 'text.final',
            text: '["Happy red animal waves","Sleepy red animal yawns"]',
          };
          return;
        }
        chatStarted.resolve();
        const search = request.tools.find(
          ({ name }) => name === 'sticker.search',
        )!;
        searches.push(await search.run({ query: 'happy', limit: 3 }));
        yield { type: 'text.final', text: 'Done' };
      },
      true,
      {
        stickers: { model: 'test-cheap' },
        agentSettings: () => ({ thinking: ['minimal', 'low'] }),
        thinkingLevels: async (model) => {
          assert.equal(model, 'test-cheap');
          return ['low', 'medium', 'high', 'xhigh', 'max'];
        },
        imageLimits: { maxBytes: 100_000, maxEdge: 512 },
        downloadAttachment: async () => ({ bytes, mime: 'image/png' }),
      },
    );
    t.after(() => allowIndex.resolve());
    f.platform.platform.capabilities.stickers = true;
    const incoming = {
      kind: 'sticker',
      index: 0,
      fileId: 'file-one',
      emoji: '😀',
      set: 'Surprise_Set',
      stickerFormat: 'static',
    } as const;
    useTelegramStickers(f.platform.platform);
    f.platform.platform.getStickerSet = async (name) => {
      setCalls.push(name);
      return [
        { ...incoming, uniqueId: 'one' },
        {
          ...incoming,
          index: 1,
          fileId: 'file-two',
          emoji: '😴',
          uniqueId: 'two',
        },
      ];
    };
    const sendUnaddressed = (
      id: string,
      chatId: string,
      set = incoming.set as string,
    ) =>
      f.platform.emit(
        inbound(id, '', {
          chatId,
          chatKind: 'group',
          userId: 'private-sender',
          chatTitle: 'private-title',
          attachments: [{ ...incoming, set }],
        }),
      );
    await sendUnaddressed('sticker-a', 'private-origin');
    await modelStarted.promise;
    await sendUnaddressed('sticker-b', 'second-origin');
    await f.platform.emit(
      inbound('search-early', 'Search for a happy sticker'),
    );
    await chatStarted.promise;
    await f.gateway.idle();
    assert.equal(modelCalls, 1);
    assert.deepEqual(searches, [[]]);
    assert.deepEqual(setCalls, ['surprise_set']);
    allowIndex.resolve();
    for (
      let i = 0;
      i < 100 && !f.store.hasStickerSet('surprise_set', adapterId);
      i++
    )
      await delay(10);
    assert.ok(f.store.hasStickerSet('surprise_set', adapterId));
    await f.platform.emit(inbound('search-late', 'Search now'));
    await f.gateway.idle();
    assert.deepEqual(searches.at(-1), [
      {
        fileId: 'file-one',
        emoji: '😀',
        description: 'Happy red animal waves',
      },
    ]);
    assert.deepEqual(f.store.getStickerDescriptions('surprise_set'), [
      { uniqueId: 'one', description: 'Happy red animal waves' },
      { uniqueId: 'two', description: 'Sleepy red animal yawns' },
    ]);
    const usage = f.trace.recent.find(
      ({ name, attrs }) =>
        name === 'agent.usage' && attrs.purpose === 'sticker-index',
    );
    assert.equal(usage?.attrs.inputTokens, 24);
    assert.equal(usage?.attrs.costUsd, 0.0001);
    await f.platform.emit(
      inbound('not-owner', '/sticker block surprise_set', { userId: 'member' }),
    );
    assert.equal(f.store.isStickerSetBlocked('surprise_set'), false);
    await f.platform.emit(inbound('block', '/sticker block surprise_set'));
    await f.platform.emit(
      inbound('block-unknown', '/sticker block never_seen'),
    );
    await sendUnaddressed('sticker-c', 'private-origin', 'never_seen');
    await f.platform.emit(inbound('search-blocked', 'Search again'));
    await f.gateway.idle();
    assert.deepEqual(searches.at(-1), []);
    assert.deepEqual(setCalls, ['surprise_set']);
    await f.platform.emit(
      inbound('list-group', '/sticker', { chatKind: 'group' }),
    );
    assert.match(
      f.platform.sent.at(-1)!.text,
      /surprise_set · 2 stickers · blocked/,
    );
    await f.platform.emit(inbound('list-dm', '/sticker'));
    assert.match(
      f.platform.sent.at(-1)!.text,
      /surprise_set · 2 stickers · blocked/,
    );
    await f.platform.emit(inbound('unblock', '/sticker unblock SURPRISE_SET'));
    assert.equal(f.store.searchStickers(adapterId, 'happy', 1).length, 1);
  },
);

test(
  'sticker failures record a sanitized error and retry only after ten minutes',
  { timeout: 10_000 },
  async (t) => {
    if (spawnSync('ffmpeg', ['-version']).status !== 0) {
      t.skip('ffmpeg is unavailable');
      return;
    }
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const bytes = staticStickerPng;
    const errorMessage = 'Sticker model rejected the request';
    let modelCalls = 0;
    const f = await fixture(
      t,
      async function* (request) {
        assert.equal(request.purpose, 'sticker-index');
        assert.equal(request.model, 'default');
        assert.equal(Object.hasOwn(request, 'thinking'), false);
        if (++modelCalls === 1) {
          const { data, mime } = request.images![0]!;
          const windowsFile = String.raw`C:\workspace\internal sticker.png`;
          throw new Error(
            `${errorMessage} token=fake-token '${workspaceFile}' '${windowsFile}' data:${mime};base64,${data} ${request.context[0]!.content}\nprivate continuation`,
          );
        }
        yield { type: 'text.final', text: '["A happy sticker"]' };
      },
      true,
      {
        stickers: { model: 'default' },
        agentSettings: () => ({ thinking: ['minimal', 'low'] }),
        thinkingLevels: async (model) => {
          assert.equal(model, 'default');
          return undefined;
        },
        imageLimits: { maxBytes: 100_000, maxEdge: 512 },
        downloadAttachment: async () => ({ bytes, mime: 'image/png' }),
      },
    );
    const workspaceFile = join(dirname(f.path), 'internal image.png');
    const sticker = {
      kind: 'sticker',
      index: 0,
      fileId: 'retry-file',
      uniqueId: 'retry-unique',
      set: 'Retry_Set',
      stickerFormat: 'static',
    } as const;
    let fetches = 0;
    useTelegramStickers(f.platform.platform);
    f.platform.platform.getStickerSet = async () => {
      fetches++;
      return [sticker];
    };
    const observe = (id: string) =>
      f.platform.emit(
        inbound(id, '', {
          chatKind: 'group',
          userId: 'member',
          attachments: [sticker],
        }),
      );
    const failed = () =>
      f.logs.find(({ event }) => event === 'sticker.index_failed');
    await observe('first');
    await until(t, () => !!failed());
    const message = failed()?.error;
    assert.ok(message);
    assert.ok(message.includes(errorMessage));
    // The full error keeps its stack; prompts, images and paths outside stack frames are removed.
    assert.match(message, /\n {4}at /u);
    const [heading = '', ...frames] = message.split('\n');
    assert.doesNotMatch(
      [heading, ...frames.filter((line) => !/^\s+at /u.test(line))].join('\n'),
      /fake-token|internal image|internal sticker|data:image|base64|Describe the first|private continuation|\r/,
    );
    assert.doesNotMatch(message, /fake-token|internal image|data:image/);
    const span = f.trace.recent.find(({ name }) => name === 'sticker.index');
    assert.equal(span?.status, 'error');
    assert.equal(span?.attrs.error, message);
    const run = f.trace.recent.find(({ name }) => name === 'agent.run');
    assert.equal(run?.attrs.purpose, 'sticker-index');
    assert.equal(run?.attrs.error, message);
    assert.equal(f.store.hasStickerSet('retry_set', adapterId), false);

    t.mock.timers.tick(10 * 60_000 - 1);
    await observe('too-early');
    await setImmediate();
    assert.equal(fetches, 1);
    assert.equal(modelCalls, 1);

    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(fetches, 1);
    await observe('after-backoff');
    await until(t, () => f.store.hasStickerSet('retry_set', adapterId));
    assert.equal(fetches, 2);
    assert.equal(modelCalls, 2);
  },
);
