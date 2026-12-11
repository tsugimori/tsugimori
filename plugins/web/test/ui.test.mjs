import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  chatHref,
  chatTasksHref,
  commandProgress,
  resultLine,
  retriggerConfirm,
  retriggerState,
  taskState,
  timeline,
} from '../ui/app/lib/chat.ts';
import { hunks, lineDiff } from '../ui/app/lib/diff.ts';
import { reloadEvents } from '../ui/app/lib/events.ts';
import { chatPath } from '../ui/app/lib/format.ts';
import { catalogs } from '../ui/app/lib/i18n.ts';
import {
  jobReason,
  limitText,
  questionLine,
  runnerJobTone,
} from '../ui/app/lib/jobs.ts';
import { renderMarkdown } from '../ui/app/lib/markdown.ts';
import { navEntry } from '../ui/app/lib/nav.ts';
import { requirementsOpening } from '../ui/app/lib/requirements.ts';
import {
  deliveryState,
  staleMinutes,
  ticketTone,
} from '../ui/app/lib/status.ts';
import {
  blankFilters,
  dayText,
  parseDay,
  taskQuery,
} from '../ui/app/lib/tasks.ts';
import {
  ago,
  clock,
  dateTime,
  duration,
  monthDay,
  shortTime,
  zoneName,
} from '../ui/app/lib/time.ts';

test('task detail pages belong to the task list entry of the navigation', () => {
  assert.equal(navEntry('/task/abc')?.to, '/tasks');
  assert.equal(navEntry('/develop/60')?.to, '/develop');
  assert.equal(navEntry('/overview')?.to, '/overview');
  assert.equal(navEntry('/jobs/7e624fda')?.to, '/jobs');
  assert.equal(navEntry('/runners')?.to, '/runners');
  assert.equal(navEntry('/chats/telegram/-100')?.to, '/chats');
  assert.equal(navEntry('/nowhere'), undefined);
});

test('task filters become API dates in the workspace time zone, end day included', () => {
  const query = new URL(
    'http://x' +
      taskQuery(
        { ...blankFilters(), from: '2026-12-01', to: '2026-12-10', q: 'x' },
        'oldest',
        'Asia/Taipei',
        'next',
      ),
  ).searchParams;
  assert.equal(query.get('since'), '2026-12-01T00:00:00+08:00');
  assert.equal(query.get('before'), '2026-12-11T00:00:00+08:00');
  assert.equal(query.get('sort'), 'oldest');
  assert.equal(query.get('cursor'), 'next');
  assert.equal(query.get('limit'), '25');
});

test('typed filter dates become URL days, and URL days show as typed dates', () => {
  for (const text of [
    '2026/12/10',
    '2026-12-10',
    ' 2026/12/10 ',
    '2026.12.10',
    '2026年12月10日',
  ])
    assert.equal(parseDay(text), '2026-12-10', text);
  assert.equal(parseDay('2026/1/5'), '2026-01-05');
  assert.equal(parseDay(''), '');
  assert.equal(parseDay('  '), '');
  for (const text of [
    '2026/02/30',
    '2026/13/01',
    '12/10',
    'yesterday',
    '2026/12',
  ])
    assert.equal(parseDay(text), undefined, text);
  assert.equal(dayText('2026-12-10'), '2026/12/10');
  assert.equal(dayText(''), '');
  // A value that is no day stays as written, so the URL's error shows it.
  assert.equal(dayText('soon'), 'soon');
});

test('markdown renders formatting and escapes stored HTML and unsafe URLs', () => {
  const html = renderMarkdown(
    [
      '**Title**',
      '',
      '<script>alert(1)</script><img src=x onerror=alert(1)>',
      '',
      '[unsafe](javascript:alert%281%29) [obfuscated](java&#115;cript:alert%281%29)',
      '',
      '[reference](https://example.test/path?a=1&b=2)',
      '',
      '![external image](https://example.test/asset)',
    ].join('\n'),
  );
  assert.match(html, /<strong>Title<\/strong>/);
  assert.match(html, /&lt;script&gt;|&lt;img/);
  assert.match(html, /href="https:\/\/example.test\/path\?a=1&amp;b=2"/);
  assert.doesNotMatch(html, /<(?:script|img)\b|href="(?:javascript|java&)/i);
});

/** Every key path of a catalog, with functions as leaves. */
function keys(value, prefix = '') {
  return typeof value === 'object' && value !== null
    ? Object.entries(value).flatMap(([key, child]) =>
        keys(child, `${prefix}${key}.`),
      )
    : [prefix];
}

test('the en and zh-TW catalogs have the same keys', () => {
  assert.deepEqual(keys(catalogs['zh-TW']).sort(), keys(catalogs.en).sort());
  assert.equal(catalogs['zh-TW'].chatFallback, '聊天室');
  assert.equal(
    catalogs['zh-TW'].ticket.answerIn('Telegram', '#60-Q2'),
    '請在 Telegram 回覆 #60-Q2',
  );
});

test('statuses map to the design tones', () => {
  assert.deepEqual(
    ['discussing', 'todo', 'in_progress', 'done', 'deferred', 'dropped'].map(
      ticketTone,
    ),
    ['primary', 'neutral', 'run', 'ok', 'neutral', 'neutral'],
  );
});

test('delivery is not deployed, awaiting verification, or verified', () => {
  const merged = { at: 1, sha: 'a' };
  const deployed = { at: 2, sha: 'a' };
  assert.equal(
    deliveryState({ merged, deployed: null }, 'in_progress'),
    'notDeployed',
  );
  assert.equal(
    deliveryState({ merged, deployed }, 'in_progress'),
    'unverified',
  );
  assert.equal(deliveryState({ merged, deployed }, 'done'), 'verified');
  assert.equal(deliveryState({ merged: null, deployed: null }, 'done'), 'none');
});

test('a running job shows quiet minutes only with a stale progress time', () => {
  const now = 100 * 60_000;
  assert.equal(
    staleMinutes(
      { status: 'running', lastProgress: { at: now - 26 * 60_000 } },
      now,
    ),
    26,
  );
  assert.equal(
    staleMinutes(
      { status: 'running', lastProgress: { at: now - 60_000 } },
      now,
    ),
    undefined,
  );
  assert.equal(
    staleMinutes({ status: 'running', lastProgress: null }, now),
    undefined,
  );
  assert.equal(
    staleMinutes({ status: 'waiting_input', lastProgress: { at: 0 } }, now),
    undefined,
  );
});

test('requirements split their labeled opening lines from the body', () => {
  assert.deepEqual(
    requirementsOpening(
      '**痛點**：等很久\n**Pain point**: waits\n\n## Scope\n\n- a',
    ),
    {
      opening: [
        { label: '痛點', text: '等很久' },
        { label: 'Pain point', text: 'waits' },
      ],
      body: '## Scope\n\n- a',
    },
  );
  assert.deepEqual(requirementsOpening('Plain'), {
    opening: [],
    body: 'Plain',
  });
});

test('a line diff marks removed and added lines and groups them in hunks', () => {
  const lines = lineDiff(['a', 'b', 'c', 'd'], ['a', 'x', 'c', 'd', 'e']);
  assert.deepEqual(lines, [
    { kind: 'same', text: 'a' },
    { kind: 'del', text: 'b' },
    { kind: 'add', text: 'x' },
    { kind: 'same', text: 'c' },
    { kind: 'same', text: 'd' },
    { kind: 'add', text: 'e' },
  ]);
  assert.equal(hunks(lines).length, 2);
});

test('times use the workspace time zone and its name', () => {
  const at = Date.UTC(2026, 11, 10, 0, 5);
  assert.equal(zoneName('Asia/Taipei', 'zh-TW'), '台北');
  assert.equal(zoneName('Asia/Taipei', 'en'), 'Taipei');
  assert.equal(zoneName('America/New_York', 'en'), 'New York');
  assert.equal(clock(at, 'Asia/Taipei'), '08:05');
  assert.equal(dateTime(at, 'Asia/Taipei'), '2026-12-10 08:05');
  assert.equal(dateTime(at, 'Asia/Taipei', at), '12-10 08:05');
  assert.equal(duration(3 * 3_600_000 + 12 * 60_000, 'zh-TW'), '3 時 12 分');
  assert.equal(duration(26 * 3_600_000, 'en'), '1d 2h');
  assert.equal(ago(at - 5 * 60_000, at, 'zh-TW'), '5 分前');
  assert.equal(ago(at, at, 'en'), 'just now');
});

test('job states use the #103 tones on every page', () => {
  const statuses = [
    'running',
    'waiting_input',
    'queued',
    'waiting_quota',
    'failed',
    'interrupted',
    'timed_out',
    'done',
    'cancelled',
  ];
  assert.deepEqual(statuses.map(runnerJobTone), [
    'run',
    'wait',
    'neutral',
    'warn',
    'bad',
    'bad',
    'bad',
    'ok',
    'neutral',
  ]);
});

test('job reasons say why a job waits or ended, in the design copy', () => {
  const zh = catalogs['zh-TW'];
  const now = Date.UTC(2026, 11, 10, 7, 2);
  const job = (fields) => ({
    status: 'queued',
    stateReason: null,
    slots: null,
    quotaResetAt: null,
    question: null,
    error: null,
    timeoutMs: 6 * 3_600_000,
    ...fields,
  });
  const reason = (fields) =>
    jobReason(job(fields), zh, 'Asia/Taipei', now, 'zh-TW');
  assert.equal(
    reason({ stateReason: 'runner_busy', slots: { used: 2, max: 2 } }),
    'runner 空位已滿（runner_busy）· 已用／上限 2/2',
  );
  assert.equal(
    reason({
      status: 'waiting_quota',
      stateReason: 'quota',
      quotaResetAt: Date.UTC(2026, 11, 10, 8, 0),
    }),
    '額度用完（quota）· 重設時間 16:00',
  );
  assert.equal(
    reason({ status: 'waiting_quota', stateReason: 'quota' }),
    '額度用完（quota）· 重設時間不明',
  );
  assert.equal(
    reason({ status: 'cancelled', stateReason: 'user' }),
    '取消原因：user',
  );
  assert.equal(
    reason({ status: 'interrupted', stateReason: 'runner_offline' }),
    'runner_offline：runner 離線超過 10 分鐘',
  );
  assert.equal(
    reason({ status: 'timed_out', stateReason: 'timeout' }),
    'timeout：實際執行時間到達 6 小時上限',
  );
  assert.equal(
    reason({
      status: 'waiting_input',
      question: { text: '舊的 `tickets.events` 要保留多久？\n\n細節' },
    }),
    'lead 在等：舊的 tickets.events 要保留多久？',
  );
  assert.equal(reason({ status: 'running' }), '');
  assert.equal(limitText(90 * 60_000, 'en'), '1h 30m');
  assert.equal(questionLine('a'.repeat(80), 10), 'aaaaaaaaa…');
  assert.equal(monthDay(now, 'Asia/Taipei'), '12/10 15:02');
  assert.equal(shortTime(now - 60_000, 'Asia/Taipei', now), '15:01');
  assert.equal(shortTime(now - 86_400_000, 'Asia/Taipei', now), '12/09 15:02');
});

test('chat links use the real routes with encoded IDs', () => {
  const ref = { adapterId: 'line', chatId: 'C1/x?y' };
  assert.equal(chatHref(ref), '/chats/line/C1%2Fx%3Fy');
  assert.equal(
    chatTasksHref(ref),
    '/tasks?chat=' + encodeURIComponent('["line","C1/x?y"]'),
  );
});

test('a chat timeline attaches tasks to their message and replies to the latest run', () => {
  const task = (id, sourceSeq, startedAt, finishedAt) => ({
    id,
    sourceSeq,
    startedAt,
    finishedAt,
    createdAt: startedAt,
    status: 'sent',
    tools: [],
  });
  const message = (seq, at, direction = 'inbound') => ({
    seq,
    recordedAt: at,
    direction,
    deleted: false,
    displayName: null,
    text: String(seq),
    userId: direction === 'inbound' ? 'u' : null,
  });
  const long = task('long', 1, 10, null);
  const short = task('short', 2, 20, 40);
  const items = timeline(
    [message(3, 30, 'outbound'), message(1, 5), message(2, 15)],
    [long, short],
    (at) => (at < 10 ? 'day-1' : 'day-2'),
  );
  assert.deepEqual(
    items.map(({ message, tasks, replyTask, day }) => [
      message.seq,
      tasks.map(({ id }) => id),
      replyTask?.id,
      day,
    ]),
    [
      [1, ['long'], undefined, 5],
      [2, ['short'], undefined, 15],
      [3, [], 'short', undefined],
    ],
  );
  assert.equal(
    taskState({
      status: 'running',
      tools: [{ status: 'pending-approval' }],
    }),
    'approval',
  );
  assert.equal(
    taskState({ status: 'completed', silent: true, tools: [] }),
    'silent',
  );
});

test('the owner can re-trigger a message that never triggered or whose last task failed', () => {
  const message = (trigger, extra = {}) => ({
    seq: 1,
    direction: 'inbound',
    deleted: false,
    displayName: null,
    recordedAt: 1,
    text: 'hi',
    userId: 'u1',
    trigger,
    ...extra,
  });
  const decision = (reason, triggered) => ({
    adapterId: 'a',
    chatId: 'c',
    at: 1,
    messageId: 'm',
    reason,
    triggered,
    taskId: triggered ? 't' : null,
  });
  const task = (status, createdAt = 1) => ({ id: 't', status, createdAt });
  assert.equal(
    retriggerState(message(decision('not-allowlisted', false)), []),
    'ready',
  );
  assert.equal(retriggerState(message(undefined), []), 'ready');
  assert.equal(
    retriggerState(message(decision('mention', true)), [task('failed')]),
    'ready',
  );
  assert.equal(
    retriggerState(message(decision('mention', true)), [task('sent')]),
    'no',
  );
  assert.equal(
    retriggerState(message(decision('manual', true)), [
      task('failed'),
      task('running', 2),
    ]),
    'running',
  );
  assert.equal(
    retriggerState(message(decision('manual', true)), [task('sent')]),
    'done',
  );
  for (const extra of [
    { direction: 'outbound' },
    { deleted: true },
    { console: true },
    { userId: null },
  ])
    assert.equal(retriggerState(message(undefined, extra), []), 'no');
});

test('the re-trigger confirm states the attachments and the LINE paid push', () => {
  for (const locale of ['en', 'zh-TW']) {
    const r = catalogs[locale].chat.write.retrigger;
    const telegram = retriggerConfirm(r, {
      allowlisted: true,
      line: false,
      sender: 'Ann',
    });
    assert.equal(telegram.title, r.confirmTitle);
    assert.equal(telegram.ok, r.button);
    assert.equal(telegram.primary, true);
    const texts = telegram.body.map(({ text }) => text);
    assert.ok(texts.includes(r.who('Ann')));
    assert.ok(texts.includes(r.confirmAttachments));
    assert.ok(!texts.includes(r.confirmLine));
    assert.ok(!texts.join(' ').includes(r.ownerNote));
    const line = retriggerConfirm(r, {
      allowlisted: false,
      line: true,
      sender: 'Ann',
    }).body.map(({ text }) => text);
    assert.ok(line.includes(r.confirmAttachments));
    assert.ok(line.includes(r.confirmLine));
    assert.ok(line.join(' ').includes(r.ownerNote));
  }
  assert.match(catalogs.en.chat.write.retrigger.confirmLine, /50 seconds/);
  assert.match(catalogs.en.chat.write.retrigger.confirmLine, /paid push/);
  assert.match(catalogs['zh-TW'].chat.write.retrigger.confirmLine, /50 秒/);
  assert.match(
    catalogs['zh-TW'].chat.write.retrigger.confirmAttachments,
    /下載/,
  );
});

test('a ticket work chat links to its ticket, a platform chat to its chat page', () => {
  assert.equal(chatPath({ adapterId: '~work', chatId: '127' }), '/develop/127');
  assert.equal(
    chatPath({ adapterId: 'telegram', chatId: '-100/1' }),
    '/chats/telegram/-100%2F1',
  );
});

test('removing a chat from the allowlist always states the cancelled approvals', () => {
  assert.equal(
    catalogs['zh-TW'].chat.write.allowlist.removed(0),
    '已移出白名單，取消了 0 筆待核准',
  );
  assert.equal(
    catalogs['zh-TW'].chat.write.allowlist.removed(2),
    '已移出白名單，取消了 2 筆待核准',
  );
  assert.equal(
    catalogs.en.chat.write.allowlist.removed(0),
    'Removed from the allowlist; 0 pending approvals cancelled',
  );
  assert.equal(
    catalogs.en.chat.write.allowlist.removed(1),
    'Removed from the allowlist; 1 pending approval cancelled',
  );
});

test('a decided console card keeps its result line', () => {
  const card = (text, extra = {}) => ({
    console: true,
    deleted: false,
    direction: 'outbound',
    text,
    ...extra,
  });
  assert.equal(
    resultLine(
      card('Card\nline\nmore\n\n✅ 已同意 · 月太 · 2026-12-11 11:16\n'),
    ),
    '✅ 已同意 · 月太 · 2026-12-11 11:16',
  );
  assert.equal(
    resultLine(card('Card\n\n⌛ Expired · 2026-12-11 11:16')),
    '⌛ Expired · 2026-12-11 11:16',
  );
  assert.equal(
    resultLine(card('Card\n🚫 已撤回 · 2026-12-11')),
    '🚫 已撤回 · 2026-12-11',
  );
  assert.equal(
    resultLine(card('Card\n❌ 已拒絕 · 月太 · 12-11')),
    '❌ 已拒絕 · 月太 · 12-11',
  );
  assert.equal(resultLine(card('Card\nplain end')), undefined);
  assert.equal(resultLine(card('✅ ok', { console: false })), undefined);
  assert.equal(resultLine(card('✅ ok', { direction: 'inbound' })), undefined);
});

test('a console command follows its task to the reply', () => {
  const message = (seq, extra = {}) => ({
    seq,
    direction: 'outbound',
    console: true,
    deleted: false,
    recordedAt: seq * 1000,
    text: 'reply',
    ...extra,
  });
  const task = (status, extra = {}) => ({
    id: 't1',
    status,
    createdAt: 10_000,
    startedAt: 10_000,
    finishedAt: status === 'running' ? null : 20_000,
    tools: [],
    ...extra,
  });
  const command = { after: 9, taskId: 't1' };
  const asked = message(10, { direction: 'inbound' });
  assert.equal(commandProgress(command, [asked], [task('running')]), 'sent');
  assert.equal(
    commandProgress(command, [asked, message(11)], [task('sent')]),
    'replied',
  );
  assert.equal(
    commandProgress(
      command,
      [asked, message(11), message(12, { console: undefined })],
      [task('sent')],
    ),
    'posted',
  );
  assert.equal(
    commandProgress(command, [asked], [task('completed', { silent: true })]),
    'silent',
  );
  assert.equal(
    commandProgress(command, [asked, message(11)], [task('failed')]),
    'failed',
  );
  // Without a task ID, the next console-only reply counts; older ones do not.
  assert.equal(commandProgress({ after: 9 }, [message(8)], []), 'sent');
  assert.equal(
    commandProgress({ after: 9 }, [message(8), message(11)], []),
    'replied',
  );
});

test('the reject confirm states the request summary as one sentence, as in the design', () => {
  const p = catalogs['zh-TW'].chat.write.pending;
  assert.equal(
    p.confirmBody(
      '爸爸',
      'schedule.create',
      '排程提醒',
      '家庭群組',
      '今晚 18:30 在這個聊天室提醒「該出門了」',
    ),
    '爸爸在「家庭群組」申請 schedule.create（排程提醒）：今晚 18:30 在這個聊天室提醒「該出門了」。',
  );
  // A summary that already ends a sentence gets no second mark.
  assert.equal(
    p.confirmBody('爸爸', 'exec.request', null, '家庭群組', '查 wiki。'),
    '爸爸在「家庭群組」申請 exec.request：查 wiki。',
  );
  assert.equal(
    catalogs.en.chat.write.pending.confirmBody(
      'Dad',
      'schedule.create',
      null,
      'Family',
      'Tonight at 18:30 in this chat, remind “Go”',
    ),
    'Dad asked for schedule.create in “Family”: Tonight at 18:30 in this chat, remind “Go”.',
  );
  assert.equal(
    p.confirmBody('爸爸', 'schedule.create', null, '家庭群組', null),
    '爸爸在「家庭群組」申請 schedule.create。',
  );
  assert.equal(catalogs['zh-TW'].chat.tasks.more(49), '顯示更多（還有 49 個）');
});

test('approval events reload page data like task events, so a new approval shows while its task runs', () => {
  assert.deepEqual([...reloadEvents].sort(), ['approval', 'reset', 'task']);
});

test('the job and runner pages show the design’s error boxes, while /develop keeps its #60 panel', async () => {
  const { readFile } = await import('node:fs/promises');
  const page = (path) =>
    readFile(new URL(`../ui/app/pages/${path}`, import.meta.url), 'utf8');
  for (const path of ['jobs/index.vue', 'runners.vue'])
    assert.match(await page(path), /<LoadError[^>]*\sdetails-line[\s>]/, path);
  const job = await page('jobs/[id].vue');
  assert.match(job, /class="empty job-error"/);
  assert.doesNotMatch(job, /<LoadError/);
  for (const path of ['develop/index.vue', 'develop/[id].vue']) {
    const source = await page(path);
    assert.match(source, /<ErrorPanel/, path);
    assert.doesNotMatch(source, /<LoadError/, path);
  }
});
