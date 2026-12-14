import type { RunResult, SandboxRun } from '@tsugimori/plugin-sdk';
import type {
  ScheduleRecord,
  ScheduleRun,
  ScheduleScriptOutcome,
} from '@tsugimori/storage';
import type { TestContext } from 'node:test';

import { Scheduler } from '@tsugimori/scheduler';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { approvalPrompt } from '../src/approval-messages.ts';
import {
  runScheduleScript,
  type ScheduleScriptDependencies,
} from '../src/schedule-scripts.ts';
import { chat, fixture, migratedStore, until } from './fixtures/gateway.ts';

const minute = 60_000;
const scheduleId = 'abcdef00-0000-4000-8000-000000000000';

function scriptSchedule(
  overrides: Partial<ScheduleRecord> = {},
): ScheduleRecord {
  const at = Date.now() + minute;
  return {
    adapterId: 'fake',
    chatId: 'room',
    id: scheduleId,
    action: { kind: 'script', interpreter: 'python3', code: 'print(1)' },
    address: { chatId: 'room' },
    target: { chatId: 'room' },
    createdBy: 'owner',
    deliveryApprovedBy: 'owner',
    mentions: [],
    missed: 'latest',
    nextDueAt: at,
    status: 'active',
    timezone: 'UTC',
    trigger: { kind: 'interval', at, minutes: 10 },
    ...overrides,
  };
}

/** Runs a script schedule in turn with fake results, keeping each outcome like the store. */
function scriptRunner(
  options: Partial<ScheduleScriptDependencies> & {
    authorized?: () => boolean;
  } = {},
) {
  const sent: string[] = [];
  const logged: string[] = [];
  const argv: string[][] = [];
  let previous: ScheduleScriptOutcome | undefined;
  const once = async (
    result: Partial<RunResult> | Error | 'hang',
    extra: Partial<ScheduleScriptDependencies> = {},
  ) => {
    const outcome = await runScheduleScript(
      scriptSchedule(),
      { dueAt: 1 },
      {
        authorized: () => true,
        delayNote: '',
        locale: 'en',
        log: (event) => logged.push(event),
        previous: () => previous,
        redact: (text) => text.replaceAll('sk-secret', '[redacted]'),
        run: async (command, { signal }) => {
          argv.push(command);
          if (result instanceof Error) throw result;
          if (result === 'hang') {
            await new Promise((resolve) =>
              signal.addEventListener('abort', resolve, { once: true }),
            );
            signal.throwIfAborted();
          }
          return { exitCode: 0, stdout: '', stderr: '', ...(result as object) };
        },
        send: async (text) => {
          sent.push(text);
          return 'sent';
        },
        ...options,
        ...extra,
      },
    );
    if (outcome.script) previous = outcome.script;
    return outcome;
  };
  return { argv, logged, once, sent };
}

test('a script run sends its trimmed stdout as the message and records it', async () => {
  const runner = scriptRunner();
  const outcome = await runner.once(
    { stdout: '\n日圓匯率 17:47\n[Google](https://g.example) 0.2044\n\n' },
    { delayNote: '[late]\n\n' },
  );
  assert.deepEqual(runner.argv, [['python3', '-c', 'print(1)']]);
  assert.deepEqual(runner.sent, [
    '[late]\n\n日圓匯率 17:47\n[Google](https://g.example) 0.2044',
  ]);
  assert.equal(outcome.status, 'sent');
  assert.deepEqual(outcome.script, {
    exitCode: 0,
    failures: 0,
    notified: false,
    result: 'sent',
    stderr: '',
    stdout: '\n日圓匯率 17:47\n[Google](https://g.example) 0.2044\n\n',
  });
});

test('empty stdout sends nothing and records why', async () => {
  const runner = scriptRunner();
  const outcome = await runner.once({ stdout: ' \n\t' });
  assert.deepEqual(runner.sent, []);
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.script?.result, 'empty');
});

test('failures notify once at the second in a row, stay quiet after, and recovery is announced', async () => {
  const runner = scriptRunner();
  const failure = {
    exitCode: 1,
    stderr: 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nboom sk-secret\n',
  };
  const first = await runner.once(failure);
  assert.equal(first.status, 'failed');
  assert.deepEqual(runner.sent, []);
  assert.equal(first.script?.result, 'exit');
  assert.equal(first.script?.notice, 'pending');
  assert.equal(first.script?.failures, 1);

  const second = await runner.once(failure);
  assert.equal(second.script?.notice, 'failure');
  assert.equal(second.script?.notified, true);
  assert.equal(runner.sent.length, 1);
  assert.equal(
    runner.sent[0],
    "Scheduled script #abcdef failed 2 times in a row, so nothing was sent. I won't report each further failure and will tell you when it works again. Details are in the admin console.\n\nExit code: 1\nLast lines of stderr:\n```\nline 3\nline 4\nline 5\nline 6\nboom [redacted]\n```",
  );
  assert.match(second.script!.stderr, /boom \[redacted\]/);

  const third = await runner.once(failure);
  assert.equal(third.script?.notice, 'notified');
  assert.equal(third.script?.failures, 3);
  assert.equal(runner.sent.length, 1);

  const recovered = await runner.once({ stdout: 'ok' });
  assert.equal(recovered.status, 'sent');
  assert.deepEqual(runner.sent.slice(1), [
    'ok',
    'Scheduled script #abcdef works again after 3 failed runs.',
  ]);
  assert.equal(recovered.script?.notice, 'recovery');
  assert.equal(recovered.script?.failures, 0);
  assert.equal(recovered.script?.notified, false);

  // A single failure after recovery starts a new streak without a notice.
  await runner.once(failure);
  await runner.once({ stdout: '' });
  assert.equal(runner.sent.length, 3);
});

test('a recovery without an earlier failure notice sends no recovery notice', async () => {
  const runner = scriptRunner();
  await runner.once({ exitCode: 2 });
  const outcome = await runner.once({ stdout: 'back' });
  assert.deepEqual(runner.sent, ['back']);
  assert.equal(outcome.script?.notice, undefined);
});

test('a timeout and a sandbox error count as failures with their own detail', async () => {
  const runner = scriptRunner({ timeoutMs: 20 });
  const timedOut = await runner.once('hang');
  assert.equal(timedOut.script?.result, 'timeout');
  assert.equal(timedOut.script?.exitCode, null);
  const error = await runner.once(new Error('No execution backend sk-secret'));
  assert.equal(error.script?.result, 'error');
  assert.equal(error.script?.failures, 2);
  assert.deepEqual(runner.logged, ['schedule.script_failed']);
  assert.match(runner.sent[0]!, /The sandbox could not run it/);
  assert.match(runner.sent[0]!, /No execution backend \[redacted\]/);

  const timeouts = scriptRunner({ timeoutMs: 20 });
  await timeouts.once('hang');
  await timeouts.once('hang');
  assert.match(timeouts.sent[0]!, /\n\nTimed out after 0 s$/);
});

test('script notices are localized in zh-TW', async () => {
  const runner = scriptRunner({ locale: 'zh-TW' });
  await runner.once({ exitCode: 1, stderr: 'Traceback' });
  await runner.once({ exitCode: 1, stderr: 'Traceback' });
  await runner.once({ stdout: '日圓匯率' });
  assert.deepEqual(runner.sent, [
    '排程腳本 #abcdef 已連續失敗 2 次，這幾次都沒有發出訊息。之後連續失敗不再個別通知，恢復時會再通知；詳情見管理後台。\n\n結束碼：1\nstderr 最後幾行：\n```\nTraceback\n```',
    '日圓匯率',
    '排程腳本 #abcdef 已恢復正常（先前連續失敗 2 次）。',
  ]);
});

test('denied proxy hosts are recorded with stderr', async () => {
  const runner = scriptRunner();
  const outcome = await runner.once({
    exitCode: 1,
    stderr: 'URLError',
    deniedHosts: ['www.google.com'],
  } as Partial<RunResult>);
  assert.equal(
    outcome.script?.stderr,
    'URLError\nThe proxy blocked www.google.com; this network mode admits only domains with standing approval.',
  );
});

test('a schedule that is no longer authorized sends nothing', async () => {
  const runner = scriptRunner({ authorized: () => false });
  const outcome = await runner.once({ stdout: 'rate' });
  assert.deepEqual(runner.sent, []);
  assert.equal(outcome.status, 'skipped');
});

test('the store keeps script outcomes on runs and other runs stay without one', async (t) => {
  const store = await migratedStore();
  t.after(() => store.close());
  const schedule = scriptSchedule();
  assert.ok(store.createSchedule(schedule, 20));
  const message = scriptSchedule({
    id: 'bcdef000-0000-4000-8000-000000000000',
    action: { kind: 'message', text: 'Reminder' },
  });
  assert.ok(store.createSchedule(message, 20));
  const outcome: ScheduleScriptOutcome = {
    exitCode: 1,
    failures: 1,
    notice: 'pending',
    notified: false,
    result: 'exit',
    stderr: 'boom',
    stdout: '',
  };
  let current = schedule;
  for (const [index, record] of [schedule, message].entries()) {
    const due = record.nextDueAt!;
    const run: ScheduleRun = {
      scheduleId: record.id,
      dueAt: due,
      startedAt: due,
      finishedAt: null,
      status: 'claimed',
    };
    assert.ok(store.claimScheduleRun(record, run, due + 10 * minute));
    store.finishScheduleRun({
      ...run,
      status: index === 0 ? 'failed' : 'sent',
      finishedAt: due + 1,
      ...(index === 0 && { script: outcome }),
    });
    if (index === 0) current = store.getSchedule(record.id)!;
  }
  assert.deepEqual(
    store.lastScriptOutcome(schedule.id, current.nextDueAt!),
    outcome,
  );
  assert.equal(
    store.lastScriptOutcome(schedule.id, schedule.nextDueAt!),
    undefined,
  );
  assert.deepEqual(store.adminScheduleScriptRuns(schedule.id, 10), [
    {
      scheduleId: schedule.id,
      dueAt: schedule.nextDueAt,
      startedAt: schedule.nextDueAt,
      finishedAt: schedule.nextDueAt! + 1,
      status: 'failed',
      script: outcome,
    },
  ]);
  assert.deepEqual(store.adminScheduleScriptRuns(message.id, 10), []);
  assert.equal(store.adminLastScheduleRun(message.id), message.nextDueAt);
});

async function schedulerFor(t: TestContext) {
  const store = await migratedStore();
  t.after(() => store.close());
  const room = { adapterId: 'fake', chatId: 'room' };
  store.recordInbound(
    { ...room, kind: 'group', title: null },
    { adapterId: 'fake', userId: 'owner', display: null },
    {
      ...room,
      direction: 'inbound',
      messageId: 'origin',
      raw: null,
      replyTo: null,
      text: 'Origin',
      threadId: null,
      userId: 'owner',
    },
  );
  const requests: Parameters<
    ConstructorParameters<typeof Scheduler>[0]['approve']
  >[1][] = [];
  const scheduler = new Scheduler({
    attachedAdapters: () => [],
    approve: async (_task, request) => {
      requests.push(request);
      return { pending: true };
    },
    canSchedule: () => true,
    deliver: async () => assert.fail('Unexpected schedule run'),
    logError: (event) => assert.fail(event),
    mentionSyntax: () => undefined,
    model: () => 'test',
    isOwner: ({ userId }) => userId === 'owner',
    primaryOwner: () => 'owner',
    settings: () => ({ timezone: 'UTC' }),
    store,
  });
  const tools = new Map(scheduler.tools().map((tool) => [tool.name, tool]));
  const as = (userId: string) => ({
    chat: room,
    principal: { adapterId: 'fake', userId },
    taskId: 'task',
    signal: t.signal,
  });
  return { as, requests, store, tools };
}

test('script schedules follow the existing schedule approval flow', async (t) => {
  const { as, requests, store, tools } = await schedulerFor(t);
  const create = tools.get('schedule.create')!;
  const update = tools.get('schedule.update')!;
  const at = Date.now() + 10 * minute;
  const action = { kind: 'script', interpreter: 'python3', code: 'print(1)' };
  const recurring = { kind: 'interval', at, minutes: 30 };
  const room = { adapterId: 'fake', chatId: 'room' };

  // The owner's recurring group script applies at once.
  const owned = (await create.run(
    { action, trigger: recurring },
    as('owner'),
  )) as { status: string };
  assert.equal(owned.status, 'scheduled');
  assert.equal(requests.length, 0);
  const [saved] = store.listSchedules(room);
  assert.deepEqual(saved?.action, action);
  assert.equal(saved?.deliveryApprovedBy, 'owner');

  // A member's recurring group script needs delivery approval, and the card
  // names the interpreter and carries the code.
  const pending = (await create.run(
    { action, trigger: recurring },
    as('member'),
  )) as { status: string };
  assert.equal(pending.status, 'pending_approval');
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.kind, 'script');
  assert.equal(requests[0]?.interpreter, 'python3');
  assert.equal(requests[0]?.content, 'print(1)');
  assert.deepEqual(requests[0]?.reasons, ['delivery']);

  // A member's one-time script in this group needs none, like a reminder.
  const once = (await create.run(
    { action, trigger: { kind: 'once', at } },
    as('member'),
  )) as { status: string };
  assert.equal(once.status, 'scheduled');
  assert.equal(requests.length, 1);

  // An approved member script keeps its approval for a new time but needs a
  // fresh one for new code.
  const member = scriptSchedule({
    id: 'cdef0000-0000-4000-8000-000000000000',
    createdBy: 'member',
    deliveryApprovedBy: 'owner',
    nextDueAt: at,
    trigger: { kind: 'interval', at, minutes: 30 },
  });
  assert.ok(store.createSchedule(member, 20));
  await update.run(
    {
      id: member.id,
      action,
      trigger: { kind: 'interval', at, minutes: 60 },
    },
    as('member'),
  );
  assert.equal(requests.length, 1);
  assert.equal(store.getSchedule(member.id)?.deliveryApprovedBy, 'owner');
  await update.run(
    {
      id: member.id,
      action: { ...action, code: 'print(2)' },
      trigger: { kind: 'interval', at, minutes: 60 },
    },
    as('member'),
  );
  assert.equal(requests.length, 2);
  assert.equal(requests[1]?.operation, 'update');
  assert.equal(requests[1]?.content, 'print(2)');
  assert.deepEqual(store.getSchedule(member.id)?.action, action);
});

test('a script schedule stores only linkPreview false and an update without it keeps it', async (t) => {
  const { as, store, tools } = await schedulerFor(t);
  const at = Date.now() + 10 * minute;
  const action = { kind: 'script', interpreter: 'sh', code: 'echo hi' };
  const trigger = { kind: 'interval', at, minutes: 30 };
  await tools
    .get('schedule.create')!
    .run({ action: { ...action, linkPreview: false }, trigger }, as('owner'));
  const [saved] = store.listSchedules({ adapterId: 'fake', chatId: 'room' });
  assert.deepEqual(saved?.action, { ...action, linkPreview: false });
  const update = tools.get('schedule.update')!;
  await update.run({ id: saved!.id, action, trigger }, as('owner'));
  assert.deepEqual(store.getSchedule(saved!.id)?.action, {
    ...action,
    linkPreview: false,
  });
  const listed = (await tools.get('schedule.list')!.run({}, as('owner'))) as {
    summary: string;
  };
  assert.match(listed.summary, /\(no link previews\)/);
  await update.run(
    { id: saved!.id, action: { ...action, linkPreview: true }, trigger },
    as('owner'),
  );
  assert.deepEqual(store.getSchedule(saved!.id)?.action, action);
});

test('a member reminder to this group once still needs no approval', async (t) => {
  const { as, requests, tools } = await schedulerFor(t);
  const result = (await tools.get('schedule.create')!.run(
    {
      action: { kind: 'message', text: 'Stand-up' },
      trigger: { kind: 'once', at: Date.now() + minute },
    },
    as('member'),
  )) as { status: string };
  assert.equal(result.status, 'scheduled');
  assert.equal(requests.length, 0);
});

test('the approval card of a script names the interpreter and shows the code', async (t) => {
  const store = await migratedStore();
  t.after(() => store.close());
  const room = { adapterId: 'fake', chatId: 'room' };
  for (const [locale, title, interpreter] of [
    ['en', '🔔 Approval requested: Schedule a script', 'Interpreter: python3'],
    ['zh-TW', '🔔 需要你同意：排程腳本', '直譯器：python3'],
  ] as const) {
    const prompt = approvalPrompt({
      chat: room,
      locale,
      mentionSyntax: undefined,
      request: { action: 'schedule.create', resource: { type: 'global' } },
      schedule: {
        address: room,
        content: 'import json\nprint(1)',
        deliveryKey: 'k',
        dueAt: Date.UTC(2026, 11, 14, 1, 30),
        id: 's',
        interpreter: 'python3',
        kind: 'script',
        operation: 'create',
        reasons: ['delivery'],
        recipients: [],
        reuseGrant: false,
        target: room,
        timezone: 'UTC',
      },
      store,
      useButtons: true,
      workspace: '/workspace',
    });
    assert.equal(prompt.text.split('\n')[0], title);
    assert.ok(prompt.text.split('\n').includes(interpreter));
    assert.ok(prompt.text.endsWith('\nimport json\nprint(1)'));
    assert.equal(prompt.pre?.length, 'import json\nprint(1)'.length);
  }
});

test('a due script schedule sends its output from the sandbox without an agent turn', async (t) => {
  const runs: SandboxRun[] = [];
  let turns = 0;
  const f = await fixture(
    t,
    async function* () {
      turns++;
      yield { type: 'text.final', text: 'Agent' };
    },
    true,
    {
      plugins: [
        {
          name: 'fake-exec',
          execBackends: [
            {
              id: 'local-sandbox',
              capabilities: () => ({
                packages: false,
                persistent: false,
                fork: false,
                network: 'proxy',
                remote: false,
              }),
              async prepare() {
                return {
                  async exposePort() {
                    assert.fail('Unexpected exposePort');
                  },
                  async readFile() {
                    return new Uint8Array();
                  },
                  async writeFile() {},
                };
              },
              async run(_env, run) {
                runs.push(run);
                return {
                  exitCode: 0,
                  stdout:
                    '日圓匯率 17:47\n[Google](https://g.example) 0.2044\n',
                  stderr: '',
                };
              },
              async stop() {},
              async discard() {},
            },
          ],
        },
      ],
    },
  );
  f.store.recordInbound(
    { ...chat, kind: 'group', title: null },
    { adapterId: chat.adapterId, userId: 'owner', display: null },
    {
      ...chat,
      direction: 'inbound',
      messageId: 'origin',
      raw: null,
      replyTo: null,
      text: 'Origin',
      threadId: null,
      userId: 'owner',
    },
  );
  const now = Date.now();
  const schedule = scriptSchedule({
    ...chat,
    address: { chatId: chat.chatId },
    target: { chatId: chat.chatId },
    action: {
      kind: 'script',
      interpreter: 'python3',
      code: 'print(1)',
      linkPreview: false,
    },
    nextDueAt: now,
    trigger: { kind: 'interval', at: now, minutes: 10 },
  });
  assert.ok(f.store.createSchedule(schedule, 20));
  await until(t, () =>
    f.platform.sent.some(({ text }) => text.startsWith('日圓匯率')),
  );
  await until(
    t,
    () => f.store.adminScheduleScriptRuns(schedule.id, 1).length > 0,
  );
  const sent = f.platform.sent.find(({ text }) => text.startsWith('日圓匯率'))!;
  assert.equal(sent.text, '日圓匯率 17:47\n[Google](https://g.example) 0.2044');
  assert.equal(sent.format, 'markdown');
  assert.equal(sent.linkPreview, false);
  assert.deepEqual(runs[0]?.argv, ['python3', '-c', 'print(1)']);
  assert.equal(runs[0]?.network.mode, 'proxy');
  assert.equal(turns, 0);
  const [run] = f.store.adminScheduleScriptRuns(schedule.id, 1);
  assert.equal(run?.status, 'sent');
  assert.equal(run?.script.result, 'sent');
  assert.equal(run?.script.exitCode, 0);
  const console = f.gateway.admin
    .chat(chat)
    ?.schedules?.find(({ id }) => id === schedule.id);
  assert.equal(console?.action, 'script');
  assert.equal(console?.scriptRuns?.[0]?.result, 'sent');
});
