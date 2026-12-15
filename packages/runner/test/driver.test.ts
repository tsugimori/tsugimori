import type { RunnerDispatch } from '@tsugimori/core/runner-protocol';

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  access,
  appendFile,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';

import type { DriverDeps } from '../src/driver-claude.ts';

import {
  ClaudeJob,
  driverLimits,
  isFinalState,
  jobReport,
  leadSettings,
  pauseInstruction,
  testTail,
} from '../src/driver-claude.ts';
import { mirrorPath, salvageRef } from '../src/git.ts';
import { driverDeps, runnerFixture, uniqueJobId, until } from './helpers.ts';

type Event = Parameters<DriverDeps['emit']>[0];

const saved = { ...driverLimits };
afterEach(() => Object.assign(driverLimits, saved));

/** A dispatch for the job `name`, under a `uniqueJobId`. */
function dispatch(
  repo: string,
  name: string,
  prompt: string,
  delivery: RunnerDispatch['delivery'] = 'branch',
): RunnerDispatch {
  const jobId = uniqueJobId(name);
  return {
    type: 'job.dispatch',
    requestId: `request-${jobId}`,
    jobId,
    label: 'test',
    repo,
    base: 'main',
    // Each fixture has its own origin, so the name alone is unique there.
    branch: `tsugimori/test-${name}`,
    prompt,
    agent: { kind: 'claude' },
    timeoutMs: 60_000,
    activeMs: 0,
    isolated: false,
    query: false,
    delivery,
    commitIdentity: 'framework',
  };
}

async function started(
  prompt: string,
  jobId: string,
  delivery: RunnerDispatch['delivery'] = 'branch',
  extra: Partial<DriverDeps> = {},
) {
  const fixture = await runnerFixture();
  const events: Event[] = [];
  const job = new ClaudeJob(
    driverDeps(fixture, events, extra),
    ClaudeJob.newMeta(dispatch(fixture.repo, jobId, prompt, delivery), 0),
  );
  await job.save();
  await job.start();
  return { fixture, events, job };
}

const types = (events: Event[]) => events.map((event) => event.type);

const originHead = (origin: string, ref: string) =>
  execFileSync('git', ['rev-parse', `refs/heads/${ref}`], { cwd: origin })
    .toString()
    .trim();

test('a job runs to done, captures the session and reports what the lead pushed', async () => {
  const { fixture, events, job } = await started('Add the feature', 'job-done');
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  assert.deepEqual(types(events), [
    'job.started',
    'job.session',
    'job.progress',
    'job.result',
  ]);
  const session = events.find((event) => event.type === 'job.session');
  assert.equal(
    session?.type === 'job.session' && session.sessionId,
    'session-1',
  );
  const progress = events.find((event) => event.type === 'job.progress');
  assert.equal(
    progress?.type === 'job.progress' && progress.text,
    'Editing the files',
  );
  const result = events.at(-1);
  assert.ok(result?.type === 'job.result');
  assert.equal(result.status, 'done');
  assert.equal(result.pushed, true);
  assert.deepEqual(result.delivery, {
    mode: 'branch',
    ref: job.meta.dispatch.branch,
    sha: result.headSha,
  });
  assert.equal(result.commits.length, 1);
  assert.equal(result.commits[0]?.subject, 'feat: add the feature');
  assert.equal(result.diffstat.files, 1);
  assert.equal(result.diffstat.perFile[0]?.path, 'feature.txt');
  assert.equal(result.testTail, 'all 3 tests passed');
  assert.equal(
    originHead(fixture.origin, job.meta.dispatch.branch!),
    result.headSha,
  );
  // The lead pushed the job branch only.
  assert.notEqual(originHead(fixture.origin, 'main'), result.headSha);
  // The pushed worktree is removed; the branch stays in the mirror.
  await assert.rejects(access(job.meta.tree!));
  // The lead's TMPDIR is outside the worktree and removed with it.
  const call = JSON.parse(
    (await readFile(join(job.dir, 'calls.jsonl'), 'utf8')).split('\n')[0]!,
  ) as { bgWaitCeiling?: string; tmpdir: string };
  assert.equal(call.tmpdir, `/tmp/tsugimori-${job.id.slice(0, 8)}`);
  await assert.rejects(access(call.tmpdir));
  // `claude -p` waits for the lead's background subagents without a ceiling.
  assert.equal(call.bgWaitCeiling, '0');
});

test('a job offered twice while it prepares starts one lead', async () => {
  const fixture = await runnerFixture();
  const events: Event[] = [];
  const job = new ClaudeJob(
    driverDeps(fixture, events),
    ClaudeJob.newMeta(
      dispatch(fixture.repo, 'job-once', 'Add the feature', 'branch'),
      0,
    ),
  );
  await job.save();
  // The loop calls start for every queued job on each capacity change.
  await Promise.all([job.start(), job.start()]);
  // A second start would fail on the existing worktree or begin a second turn.
  assert.deepEqual(types(events), ['job.started']);
  assert.equal(job.meta.turn, 1);
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  assert.equal(
    types(events).filter((type) => type === 'job.started').length,
    1,
  );
});

test('pr mode reports the pull request URL', async () => {
  const { events, job } = await started('Add the feature', 'job-pr', 'pr');
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  const result = events.at(-1);
  assert.ok(result?.type === 'job.result');
  assert.equal(result.pushed, true);
  assert.deepEqual(result.delivery, {
    mode: 'pr',
    ref: job.meta.dispatch.branch,
    sha: result.headSha,
    url: 'https://github.com/owner/app/pull/7',
  });
});

test('direct mode pushes the base and still reports the job’s own commits', async () => {
  const { fixture, events, job } = await started(
    'Add the feature',
    'job-direct',
    'direct',
  );
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  const result = events.at(-1);
  assert.ok(result?.type === 'job.result');
  assert.equal(result.pushed, true);
  assert.deepEqual(result.delivery, {
    mode: 'direct',
    ref: 'main',
    sha: result.headSha,
  });
  assert.equal(originHead(fixture.origin, 'main'), result.headSha);
  // Counted from the base the lead reported, not from the pushed main.
  assert.equal(result.commits.length, 1);
  assert.equal(result.diffstat.files, 1);
});

test('a refused push reaches the result with the full error and keeps the work', async () => {
  const { fixture, events, job } = await started(
    'Add the feature DENIED',
    'job-denied',
    'direct',
  );
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  const result = events.at(-1);
  assert.ok(result?.type === 'job.result');
  assert.equal(result.pushed, false);
  assert.equal(result.delivery?.mode, 'direct');
  assert.equal(result.delivery?.ref, null);
  assert.match(
    result.delivery?.error ?? '',
    /Permission to owner\/app\.git denied to deploy key\nfatal: Could not read from remote repository\./,
  );
  // Unpushed work is salvaged.
  execFileSync('git', ['rev-parse', salvageRef(job.id)], {
    cwd: mirrorPath(fixture.paths, fixture.repo),
  });
});

test('a finished job without a delivery report says nothing is known to be pushed', async () => {
  const { events, job } = await started('Add it NODELIVERY', 'job-silent');
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  const result = events.at(-1);
  assert.ok(result?.type === 'job.result');
  assert.equal(result.pushed, false);
  assert.match(result.delivery?.error ?? '', /did not report a delivery/);
});

test('a delivery reported as refs/heads/<branch> is found on the remote', async () => {
  const { events, job } = await started(
    'Add the feature FULLREF',
    'job-fullref',
  );
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  const result = events.at(-1);
  assert.ok(result?.type === 'job.result');
  assert.equal(result.pushed, true);
  assert.equal(result.delivery?.ref, job.meta.dispatch.branch);
  assert.equal(result.delivery?.error, undefined);
});

test('a reported push the remote does not have is flagged', async () => {
  const { events, job } = await started('Add it NODELIVERY', 'job-false');
  await appendFile(
    join(job.dir, 'mcp.jsonl'),
    JSON.stringify({
      tool: 'delivery',
      at: Date.now(),
      ref: 'tsugimori/elsewhere',
      sha: 'a'.repeat(40),
    }) + '\n',
  );
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  const result = events.at(-1);
  assert.ok(result?.type === 'job.result');
  assert.equal(result.pushed, false);
  assert.match(
    result.delivery?.error ?? '',
    /did not find a{40} on origin\/tsugimori\/elsewhere/,
  );
});

for (const mode of ['pr', 'branch'] as const)
  test(`${mode} mode: a commit merged into the base after its branch was deleted is delivered`, async () => {
    const { fixture, events, job } = await started(
      'Add the feature MERGED DELETED',
      `job-merged-${mode}`,
      mode,
    );
    await until(
      () => job.meta.state === 'done',
      () => job.poll(),
    );
    const result = events.at(-1);
    assert.ok(result?.type === 'job.result');
    assert.equal(result.pushed, true);
    assert.deepEqual(result.delivery, {
      mode,
      ref: job.meta.dispatch.branch,
      sha: result.headSha,
      merged: true,
      ...(mode === 'pr' && { url: 'https://github.com/owner/app/pull/7' }),
    });
    assert.throws(() => originHead(fixture.origin, job.meta.dispatch.branch!));
  });

test('a commit merged into the base is delivered when its branch no longer has it', async () => {
  const { events, job } = await started(
    'Add the feature MERGED REWOUND',
    'job-merged-rewound',
  );
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  const result = events.at(-1);
  assert.ok(result?.type === 'job.result');
  assert.equal(result.pushed, true);
  assert.equal(result.delivery?.merged, true);
  assert.equal(result.delivery?.error, undefined);
});

for (const [label, prompt] of [
  ['its branch was deleted', 'Add the feature DELETED'],
  ['its branch no longer has it', 'Add the feature REWOUND'],
  ['it was never pushed', 'Add the feature NOPUSH'],
] as const)
  test(`a commit not on the base is flagged when ${label}`, async () => {
    const jobId = `job-gone-${prompt.split(' ').at(-1)!.toLowerCase()}`;
    const { events, job } = await started(prompt, jobId);
    await until(
      () => job.meta.state === 'done',
      () => job.poll(),
    );
    const result = events.at(-1);
    assert.ok(result?.type === 'job.result');
    assert.equal(result.pushed, false);
    assert.equal(result.delivery?.merged, undefined);
    assert.equal(
      result.delivery?.error,
      `The runner did not find ${result.headSha} on origin/${job.meta.dispatch.branch}.`,
    );
  });

test('a reported commit that was on the base when the job started is not taken as merged', async () => {
  const { fixture, events, job } = await started(
    'Add it NODELIVERY',
    'job-no-commit',
  );
  const startSha = originHead(fixture.origin, 'main');
  await appendFile(
    join(job.dir, 'mcp.jsonl'),
    JSON.stringify({
      tool: 'delivery',
      at: Date.now(),
      ref: job.meta.dispatch.branch,
      sha: startSha,
    }) + '\n',
  );
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  const result = events.at(-1);
  assert.ok(result?.type === 'job.result');
  assert.equal(result.pushed, false);
  assert.equal(
    result.delivery?.error,
    `The runner did not find ${startSha} on origin/${job.meta.dispatch.branch}.`,
  );
});

test('ask waits for input and the reply resumes the session', async () => {
  const { events, job } = await started('ASK first', 'job-ask');
  await until(
    () => job.meta.state === 'waiting_input',
    () => job.poll(),
  );
  const question = events.find((event) => event.type === 'job.question');
  assert.ok(question?.type === 'job.question');
  assert.equal(question.text, 'Which colour?');
  assert.deepEqual(question.options, ['red', 'blue']);
  await assert.rejects(job.reply('other-question', 'blue'), /already answered/);
  await job.reply(question.questionId, 'blue');
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  const calls = (await readFile(join(job.dir, 'calls.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { args: string[]; prompt: string });
  assert.equal(calls.length, 2);
  assert.ok(!calls[0]!.args.includes('--resume'));
  assert.deepEqual(
    calls[1]!.args.slice(
      calls[1]!.args.indexOf('--resume'),
      calls[1]!.args.indexOf('--resume') + 2,
    ),
    ['--resume', 'session-1'],
  );
  assert.equal(calls[1]!.prompt, 'blue');
  // Every turn, the resumed one too, turns off Claude's commit and PR attribution.
  for (const { args } of calls) {
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]!) as {
      attribution?: unknown;
    };
    assert.deepEqual(settings.attribution, {
      commit: '',
      pr: '',
      sessionUrl: false,
    });
  }
  assert.ok(types(events).includes('job.resumed'));
  // The answered turn starts the report afresh, as before several rounds were kept.
  const result = events.at(-1);
  assert.ok(result?.type === 'job.result');
  assert.equal(
    result.summary,
    'Added the feature.\n\n## Tests\nall 3 tests passed',
  );
  assert.equal(result.testTail, 'all 3 tests passed');
});

test('a poll while the answered turn starts neither repeats the question nor loses the next turn', async () => {
  const fixture = await runnerFixture();
  const events: Event[] = [];
  const deps = driverDeps(fixture, events);
  const job = new ClaudeJob(
    deps,
    ClaudeJob.newMeta(dispatch(fixture.repo, 'job-ask-race', 'ASK first'), 0),
  );
  // The loop's once-a-second poll lands while the answer's turn is still
  // being prepared: inside the first await of #startTurn.
  const restore = deps.backend.restoreOwnership.bind(deps.backend);
  let pollDuringStart: Promise<void> | undefined;
  deps.backend.restoreOwnership = async (paths) => {
    if (job.meta.state === 'running' && job.meta.turn === 1 && !pollDuringStart)
      await (pollDuringStart = job.poll());
    return restore(paths);
  };
  await job.save();
  await job.start();
  await until(
    () => job.meta.state === 'waiting_input',
    () => job.poll(),
  );
  // The answered turn ended with status 0.
  assert.equal((await readFile(join(job.dir, 'exit-1'), 'utf8')).trim(), '0');
  const question = events.find((event) => event.type === 'job.question');
  assert.ok(question?.type === 'job.question');
  await job.reply(question.questionId, 'blue');
  assert.ok(pollDuringStart, 'poll() ran while the turn started');
  assert.equal(job.meta.state, 'running');
  assert.equal(job.meta.turn, 2);
  assert.equal(job.meta.question, undefined);
  assert.equal(
    types(events).filter((type) => type === 'job.question').length,
    1,
  );
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  assert.deepEqual(
    types(events).filter((type) =>
      ['job.question', 'job.resumed', 'job.result'].includes(type),
    ),
    ['job.question', 'job.resumed', 'job.result'],
  );
  const result = events.at(-1);
  assert.equal(result?.type === 'job.result' && result.status, 'done');
});

for (const [marker, expected] of [
  [' AUTH=ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY'],
  [' AUTH=none', 'none'],
  ['', 'unknown'],
] as const)
  test(`a job reports the CLI credential source ${expected} with its session and in the log`, async () => {
    const logged: { event: string; fields: object }[] = [];
    const { events, job } = await started(
      `Add the feature${marker}`,
      uniqueJobId(`job-auth-${expected}`),
      'branch',
      { log: (_level, event, fields) => logged.push({ event, fields }) },
    );
    await until(
      () => job.meta.state === 'done',
      () => job.poll(),
    );
    const session = events.find((event) => event.type === 'job.session');
    assert.equal(
      session?.type === 'job.session' && session.apiKeySource,
      expected,
    );
    assert.deepEqual(
      logged.find(({ event }) => event === 'runner.job_auth')?.fields,
      { jobId: job.id, apiKeySource: expected },
    );
  });

test('a restarted runner takes the answer to a question asked before it', async () => {
  const { fixture, job } = await started('ASK first', 'job-ask-restart');
  await until(
    () => job.meta.state === 'waiting_input',
    () => job.poll(),
  );
  const events: Event[] = [];
  const mcpHelper = () =>
    readFile(join(job.dir, 'mcp.json'), 'utf8').then(
      (text) =>
        (
          JSON.parse(text) as {
            mcpServers: { tsugimori: { args: string[] } };
          }
        ).mcpServers.tsugimori.args[0],
    );
  assert.equal(await mcpHelper(), '/nonexistent/job-mcp.ts');
  // The new runner, as after an update, runs from the other slot.
  const loaded = await ClaudeJob.load(
    driverDeps(fixture, events, { mcpHelper: '/slots/b/job-mcp.ts' }),
    job.id,
  );
  assert.equal(loaded.meta.state, 'waiting_input');
  await loaded.poll();
  assert.deepEqual(events, []);
  await loaded.reply(job.meta.question!.questionId, 'blue');
  // Its turn uses the helper of the revision that starts it.
  assert.equal(await mcpHelper(), '/slots/b/job-mcp.ts');
  await until(
    () => loaded.meta.state === 'done',
    () => loaded.poll(),
  );
  assert.deepEqual(
    types(events).filter((type) => type !== 'job.progress'),
    ['job.resumed', 'job.result'],
  );
});

test('a reply to a job that is not waiting is refused', async () => {
  const { events, job } = await started('SLEEP long', 'job-reply-running');
  driverLimits.killGraceMs = 1_000;
  driverLimits.killCheckMs = 20;
  await assert.rejects(job.reply('any', 'blue'), /not waiting/);
  assert.equal(job.meta.state, 'running');
  assert.ok(!types(events).includes('job.resumed'));
  await job.cancel('user');
});

test('cancelling a job that waits for an answer finishes it as cancelled', async () => {
  const { events, job } = await started('ASK first', 'job-ask-cancel');
  await until(
    () => job.meta.state === 'waiting_input',
    () => job.poll(),
  );
  await job.cancel('user');
  const result = events.at(-1);
  assert.equal(result?.type === 'job.result' && result.status, 'cancelled');
  await assert.rejects(job.reply('any', 'blue'), /not waiting/);
});

/** Settings and hook command of the lead's turns, from the fake's calls. */
async function turnSettings(dir: string) {
  return (await readFile(join(dir, 'calls.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => {
      const { args } = JSON.parse(line) as { args: string[] };
      return JSON.parse(args[args.indexOf('--settings') + 1]!) as {
        hooks: {
          PreToolUse: { hooks: { command: string }[]; matcher: string }[];
        };
      };
    });
}

/** A job whose lead works until it is paused with `reason`. */
async function pausedJob(name: string, prompt = 'PAUSE now') {
  const run = await started(prompt, name);
  await until(() =>
    access(join(run.job.meta.tree!, 'wip.txt')).then(
      () => true,
      () => false,
    ),
  );
  await run.job.pause('Fix the general case, not only this one.');
  return run;
}

test('the pause hook blocks a tool call only while the pause file exists', async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsugimori pause '"));
  const [hook] = leadSettings(dir, '/x/lead-hook.ts').hooks.PreToolUse;
  assert.equal(hook!.matcher, '*');
  // Claude Code runs a hook command with `sh -c`; bash runs it the same.
  // A tool input larger than a pipe holds: the hook must read all of it, or
  // Claude Code counts it as failed (EPIPE) and runs the tool anyway.
  const run = (shell: string) =>
    spawnSync(shell, ['-c', hook!.hooks[0]!.command], {
      input: JSON.stringify({
        tool_name: 'Write',
        tool_input: { content: 'x'.repeat(1 << 20) },
      }),
      encoding: 'utf8',
    });
  for (const shell of ['sh', 'bash']) {
    const free = run(shell);
    assert.equal(free.error, undefined);
    assert.equal(free.status, 0);
    assert.equal(free.stderr, '');
  }
  await writeFile(join(dir, 'pause'), 'Fix the general case.');
  for (const shell of ['sh', 'bash']) {
    const blocked = run(shell);
    assert.equal(blocked.error, undefined);
    assert.equal(blocked.status, 2);
    assert.equal(blocked.stdout, '');
    assert.equal(
      blocked.stderr,
      `Fix the general case.\n${pauseInstruction}\n`,
    );
  }
});

test('pausing a running job sets the pause file its turns’ tool hook checks', async () => {
  const { job } = await pausedJob('job-pause-hook');
  assert.equal(
    await readFile(join(job.dir, 'pause'), 'utf8'),
    'Fix the general case, not only this one.',
  );
  assert.equal(job.meta.pause, 'Fix the general case, not only this one.');
  const [settings] = await turnSettings(job.dir);
  assert.deepEqual(
    settings!.hooks,
    leadSettings(job.dir, '/nonexistent/lead-hook.ts').hooks,
  );
  await job.cancel('user');
});

test('a paused turn waits for input with the reason, keeping the tree and pushing nothing, also after a restart', async () => {
  const { fixture, events, job } = await pausedJob('job-pause-end');
  // The runner restarts while the pause is pending.
  const loaded = await ClaudeJob.load(driverDeps(fixture, events), job.id);
  assert.equal(loaded.meta.pause, 'Fix the general case, not only this one.');
  await until(
    () => loaded.meta.state === 'waiting_input',
    () => loaded.poll(),
  );
  const question = events.find((event) => event.type === 'job.question');
  assert.ok(question?.type === 'job.question');
  assert.equal(question.text, 'Fix the general case, not only this one.');
  assert.equal(question.questionId, 'pause-1');
  assert.ok(!types(events).includes('job.result'));
  assert.equal(
    await readFile(join(loaded.meta.tree!, 'wip.txt'), 'utf8'),
    'work in progress\n',
  );
  assert.throws(() => originHead(fixture.origin, loaded.meta.dispatch.branch!));
  await loaded.cancel('user');
});

test('a question the paused lead asked itself wins over the pause reason', async () => {
  const { events, job } = await pausedJob('job-pause-ask', 'PAUSEASK now');
  await until(
    () => job.meta.state === 'waiting_input',
    () => job.poll(),
  );
  const question = events.find((event) => event.type === 'job.question');
  assert.ok(question?.type === 'job.question');
  assert.equal(question.text, 'Which colour?');
  assert.notEqual(question.questionId, 'pause-1');
  await job.cancel('user');
});

test('the reply to a paused job lifts the pause and starts the next turn', async () => {
  const { events, job } = await pausedJob('job-pause-reply');
  await until(
    () => job.meta.state === 'waiting_input',
    () => job.poll(),
  );
  await job.reply('pause-1', 'Go on with the general fix');
  assert.equal(job.meta.pause, undefined);
  await assert.rejects(access(join(job.dir, 'pause')));
  assert.equal(job.meta.turn, 2);
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  const result = events.at(-1);
  assert.equal(result?.type === 'job.result' && result.status, 'done');
  const calls = (await readFile(join(job.dir, 'calls.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { args: string[]; prompt: string });
  assert.equal(calls[1]!.prompt, 'Go on with the general fix');
  assert.ok(calls[1]!.args.includes('--resume'));
});

test('pausing a job that is not running is ignored', async () => {
  const { events, job } = await started('ASK first', 'job-pause-waiting');
  await until(
    () => job.meta.state === 'waiting_input',
    () => job.poll(),
  );
  await job.pause('Too late');
  assert.equal(job.meta.pause, undefined);
  await assert.rejects(access(join(job.dir, 'pause')));
  assert.equal(job.meta.state, 'waiting_input');
  assert.equal(
    types(events).filter((type) => type === 'job.question').length,
    1,
  );
  await job.cancel('user');
});

test('a usage limit waits for the reset and resumes', async () => {
  driverLimits.quotaResumeDelayMs = 0;
  // The clock jumps to the reset, which the fake lead puts up to 1 s ahead.
  let skew = 0;
  const { events, job } = await started('QUOTA now', 'job-quota', 'branch', {
    now: () => Date.now() + skew,
  });
  await until(
    () => job.meta.state === 'waiting_quota',
    () => job.poll(),
  );
  const quota = events.find((event) => event.type === 'job.quota');
  assert.ok(quota?.type === 'job.quota');
  assert.ok(quota.resetAt > Date.now() - 5_000);
  skew = Math.max(0, quota.resetAt - Date.now());
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  const resumed = events.find((event) => event.type === 'job.resumed');
  assert.equal(resumed?.type === 'job.resumed' && resumed.cause, 'quota');
  const calls = (await readFile(join(job.dir, 'calls.jsonl'), 'utf8'))
    .trim()
    .split('\n');
  assert.equal(
    (JSON.parse(calls[1]!) as { prompt: string }).prompt,
    'Continue where you stopped.',
  );
});

/** Starts a job whose usage limit reports a reset in 5 days and holds. */
async function limitedJob(name: string) {
  let skew = 0;
  const started_ = await started('QUOTAFAR now', name, 'branch', {
    now: () => Date.now() + skew,
  });
  const { job } = started_;
  await until(
    () => job.meta.state === 'waiting_quota',
    () => job.poll(),
  );
  const calls = async () =>
    (await readFile(join(job.dir, 'calls.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { args: string[]; prompt: string });
  return {
    ...started_,
    calls,
    /** Moves the clock past the next retry. */
    toRetry: () => {
      skew = job.meta.quotaRetryAt! - Date.now() + 1;
    },
  };
}

test('a usage limit that resets early resumes the job before the reported reset', async () => {
  const { calls, events, job, toRetry } = await limitedJob('job-quota-early');
  const quota = events.find((event) => event.type === 'job.quota');
  assert.ok(quota?.type === 'job.quota');
  // The reported reset is 5 days away; the retry comes after the probe interval.
  assert.ok(quota.resetAt > Date.now() + 4 * 86_400_000);
  const retryIn = job.meta.quotaRetryAt! - Date.now();
  assert.ok(retryIn > driverLimits.quotaProbeMs - 5_000);
  assert.ok(retryIn <= driverLimits.quotaProbeMs);
  // The limit resets early.
  await rm(join(job.dir, 'limited'));
  toRetry();
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  assert.deepEqual(types(events), [
    'job.started',
    'job.session',
    'job.quota',
    'job.resumed',
    'job.progress',
    'job.result',
  ]);
  const resumed = events.find((event) => event.type === 'job.resumed');
  assert.equal(resumed?.type === 'job.resumed' && resumed.cause, 'quota');
  // The job goes on in its session instead of starting over.
  const [, retry] = await calls();
  assert.equal(retry?.prompt, 'Continue where you stopped.');
  assert.equal(retry?.args[retry.args.indexOf('--resume') + 1], 'session-1');
  const result = events.at(-1);
  assert.equal(result?.type === 'job.result' && result.status, 'done');
});

test('a retry the usage limit still rejects keeps waiting without telling the gateway', async () => {
  const { calls, events, job, toRetry } = await limitedJob('job-quota-held');
  toRetry();
  await until(
    async () => (await calls()).length === 2 && !job.meta.quotaProbe,
    () => job.poll(),
  );
  assert.equal(job.meta.state, 'waiting_quota');
  // The gateway saw one pause and no resume.
  assert.deepEqual(types(events), ['job.started', 'job.session', 'job.quota']);
  // The next retry is a probe interval away, not at once.
  const retryIn = job.meta.quotaRetryAt! - Date.now();
  assert.ok(retryIn > driverLimits.quotaProbeMs - 5_000);
  for (let i = 0; i < 5; i += 1) await job.poll();
  assert.equal((await calls()).length, 2);
  assert.equal(job.meta.state, 'waiting_quota');
  await job.cancel('user');
  const result = events.at(-1);
  assert.equal(result?.type === 'job.result' && result.status, 'cancelled');
});

test('a running retry after a usage limit counts as a running turn', async () => {
  const { job, toRetry } = await limitedJob('job-quota-probe');
  assert.equal(job.turnRuns, false);
  toRetry();
  await job.poll();
  assert.equal(job.meta.state, 'waiting_quota');
  assert.equal(job.meta.quotaProbe, true);
  assert.equal(job.turnRuns, true);
  await until(
    () => !job.meta.quotaProbe,
    () => job.poll(),
  );
  assert.equal(job.turnRuns, false);
});

test('the progress tool takes over from commentary', async () => {
  const { events, job } = await started('PROGRESSGATE please', 'job-progress');
  const progress = () =>
    events.flatMap((event) =>
      event.type === 'job.progress' ? [event.text] : [],
    );
  // Commentary is progress until the lead calls the progress tool.
  await until(
    () => progress().includes('Reading the code first'),
    () => job.poll(),
  );
  await writeFile(join(job.dir, 'gate'), '');
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  assert.deepEqual(progress(), ['Reading the code first', 'Half way']);
  assert.equal(job.meta.ownProgress, true);
});

test('cancel kills the process group and salvages uncommitted work', async () => {
  driverLimits.killGraceMs = 2_000;
  driverLimits.killCheckMs = 20;
  const { fixture, events, job } = await started('SLEEP long', 'job-cancel');
  const tree = job.meta.tree!;
  await until(async () => {
    await job.poll();
    return access(join(tree, 'unsaved.txt')).then(
      () => true,
      () => false,
    );
  });
  const pid = (await readFile(join(job.dir, 'pid'), 'utf8')).trim();
  await job.cancel('user');
  const result = events.at(-1);
  assert.ok(result?.type === 'job.result');
  assert.equal(result.status, 'cancelled');
  assert.throws(() => process.kill(-Number(pid), 0));
  const mirror = mirrorPath(fixture.paths, fixture.repo);
  const files = execFileSync(
    'git',
    ['ls-tree', '-r', '--name-only', salvageRef(job.id)],
    { cwd: mirror },
  ).toString();
  assert.match(files, /unsaved\.txt/);
  await assert.rejects(access(tree));
});

test('a timeout cancel reports timed_out', async () => {
  const { events, job } = await started('SLEEP again', 'job-timeout');
  driverLimits.killGraceMs = 1_000;
  driverLimits.killCheckMs = 20;
  await until(() =>
    access(join(job.dir, 'pid')).then(
      () => true,
      () => false,
    ),
  );
  await job.cancel('timeout');
  const result = events.at(-1);
  assert.equal(result?.type === 'job.result' && result.status, 'timed_out');
});

test('a query job has no branch, pushes nothing and uses the query rules', async () => {
  for (const withRepo of [true, false]) {
    const fixture = await runnerFixture();
    const events: Event[] = [];
    const jobId = `job-query-${withRepo}`;
    const job = new ClaudeJob(driverDeps(fixture, events), {
      ...ClaudeJob.newMeta(
        {
          ...dispatch(fixture.repo, jobId, 'PROGRESS read only'),
          repo: withRepo ? fixture.repo : null,
          branch: null,
          query: true,
          delivery: null,
        },
        0,
      ),
    });
    await job.save();
    await job.start();
    const tree = job.meta.tree!;
    await until(
      () => job.meta.state === 'done',
      () => job.poll(),
    );
    const rules = await readFile(join(job.dir, 'rules.md'), 'utf8');
    assert.match(rules, /runner lead \(query\)/);
    assert.doesNotMatch(rules, /Delivery mode/);
    const result = events.at(-1);
    assert.ok(result?.type === 'job.result');
    assert.equal(result.branch, null);
    assert.equal(result.pushed, false);
    assert.equal(result.delivery, null);
    assert.equal(result.summary, 'Finished.');
    await assert.rejects(access(tree));
    if (withRepo)
      assert.equal(
        execFileSync(
          'git',
          ['for-each-ref', 'refs/tsugimori/salvage/', 'refs/heads/'],
          { cwd: mirrorPath(fixture.paths, fixture.repo) },
        ).toString(),
        '',
      );
  }
});

test('the change rules describe the lead role', async () => {
  const { job } = await started('PROGRESS lead', 'job-lead-rules');
  const rules = await readFile(join(job.dir, 'rules.md'), 'utf8');
  assert.match(rules, /lead agent for one requirement/);
  assert.match(rules, /subagents/);
  assert.match(
    rules,
    /rebase `tsugimori\/test-job-lead-rules` onto `origin\/main`/,
  );
  assert.match(rules, /Delivery mode `branch`/);
  assert.match(rules, /call the `delivery` tool/);
  // Background results wake the lead; a pending wake-up would hold the job.
  assert.match(rules, /Background results reach you by themselves/);
  assert.match(rules, /cancel any `ScheduleWakeup` \(`stop: true`\)/);
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
});

test('the lead can publish design artifacts on a claude.ai login', async () => {
  const logged: string[] = [];
  const { job } = await started('PROGRESS design', 'job-artifacts', 'branch', {
    log: (_level, event) => logged.push(event),
  });
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  const call = JSON.parse(
    (await readFile(join(job.dir, 'calls.jsonl'), 'utf8')).split('\n')[0]!,
  ) as { artifact?: string };
  assert.equal(call.artifact, '1');
  const rules = await readFile(join(job.dir, 'rules.md'), 'utf8');
  assert.match(rules, /only when the request asks for a design/);
  assert.doesNotMatch(rules, /not logged in with a claude\.ai account/);
  assert.ok(!logged.includes('runner.artifact_unavailable'));
});

test('a token login keeps its token and the lead reports that artifacts cannot be published', async () => {
  const logged: { event: string; fields: Record<string, unknown> }[] = [];
  const fixture = await runnerFixture();
  const events: Event[] = [];
  const deps = driverDeps(fixture, events, {
    log: (_level, event, fields) => logged.push({ event, fields }),
  });
  const job = new ClaudeJob(
    { ...deps, env: { ...deps.env, CLAUDE_CODE_OAUTH_TOKEN: 'tok-1' } },
    ClaudeJob.newMeta(
      dispatch(fixture.repo, 'job-token', 'PROGRESS design', 'branch'),
      0,
    ),
  );
  await job.save();
  await job.start();
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  const call = JSON.parse(
    (await readFile(join(job.dir, 'calls.jsonl'), 'utf8')).split('\n')[0]!,
  ) as { token?: string };
  // The login stays as it is: the token still reaches Claude Code.
  assert.equal(call.token, 'tok-1');
  const rules = await readFile(join(job.dir, 'rules.md'), 'utf8');
  assert.match(
    rules,
    /Artifact cannot be published: the runner is not logged in with a claude\.ai account/,
  );
  assert.doesNotMatch(rules, /use `\/design`/);
  assert.deepEqual(
    logged.filter(({ event }) => event === 'runner.artifact_unavailable'),
    [
      {
        event: 'runner.artifact_unavailable',
        fields: { jobId: job.id, reason: 'not_claude_ai_login' },
      },
    ],
  );
});

test('the test tail comes from the Tests heading', () => {
  assert.equal(
    testTail('Done.\n\n## Tests\nok 1\nok 2\n\n## Left\nnothing'),
    'ok 1\nok 2',
  );
  assert.equal(testTail('No checks were run.'), '');
  assert.equal(
    testTail('Tests:\n' + 'x'.repeat(9000)).length,
    driverLimits.testTailBytes,
  );
});

async function finished(prompt: string, jobId: string) {
  const run = await started(prompt, jobId, 'pr');
  await until(
    () => isFinalState(run.job.meta.state),
    () => run.job.poll(),
  );
  const result = run.events.at(-1);
  assert.ok(result?.type === 'job.result');
  return { ...run, result };
}

const prDelivery = (job: ClaudeJob, sha: null | string) => ({
  mode: 'pr',
  ref: job.meta.dispatch.branch,
  sha,
  url: 'https://github.com/owner/app/pull/7',
});

test('a job with one round reports its result unchanged', async () => {
  const { job, result } = await finished('Add the feature', 'job-one-round');
  assert.equal(result.status, 'done');
  assert.equal(
    result.summary,
    'Added the feature.\n\n## Tests\nall 3 tests passed',
  );
  assert.equal(result.testTail, 'all 3 tests passed');
  assert.equal(result.pushed, true);
  assert.deepEqual(result.delivery, prDelivery(job, result.headSha));
  assert.equal(job.meta.earlierRounds, undefined);
  // One round never gets a heading, however long its result.
  const long = 'x'.repeat(driverLimits.summaryBytes * 2);
  assert.equal(jobReport(long), long);
  assert.equal(jobReport(long, []), long);
});

test('a later round keeps the full report of the round before it', async () => {
  const { job, result } = await finished('ROUNDS two', 'job-two-rounds');
  assert.equal(result.status, 'done');
  assert.equal(
    result.summary,
    [
      '--- Round 2 (latest) ---',
      'That notice is a leftover background wait.',
      '',
      '--- Round 1 ---',
      'PR merged, all done.',
      '',
      '## Tests',
      'all 3 tests passed',
    ].join('\n'),
  );
  // The tests come from the latest round only, which has none.
  assert.equal(result.testTail, '');
  assert.equal(result.pushed, true);
  assert.deepEqual(result.delivery, prDelivery(job, result.headSha));
});

test('the tests of a job with several rounds come from the latest round', async () => {
  const { result } = await finished('ROUNDS LATEFULL', 'job-late-full');
  assert.match(result.summary, /^--- Round 2 \(latest\) ---\nChecks passed\./);
  assert.match(result.summary, /--- Round 1 ---\nWaiting for the checks\.$/);
  assert.equal(result.testTail, 'all 5 tests passed');
});

test('three rounds report all three, the latest first', async () => {
  const { result } = await finished('ROUNDS3 now', 'job-three-rounds');
  assert.equal(
    result.summary,
    [
      '--- Round 3 (latest) ---',
      'That notice is a leftover background wait.',
      '',
      '--- Round 2 ---',
      'Still waiting on CI.',
      '',
      'Tests: 1 test failed',
      '',
      '--- Round 1 ---',
      'PR merged, all done.',
      '',
      '## Tests',
      'all 3 tests passed',
    ].join('\n'),
  );
  assert.equal(result.testTail, '');
});

test('the report budget keeps the latest round and drops the oldest ones', async () => {
  driverLimits.summaryBytes = 40;
  const { job, result } = await finished('ROUNDS3 budget', 'job-round-budget');
  assert.ok(result.summary.startsWith('--- Round 3 (latest) ---\nThat'));
  assert.equal(Buffer.byteLength(result.summary) <= 40, true);
  // Round 2 alone fills the budget, so round 1 is not kept.
  assert.deepEqual(
    job.meta.earlierRounds?.map(({ round }) => round),
    [2],
  );
});

test('a job whose latest round fails still fails with that round’s error', async () => {
  const { result } = await finished('ROUNDSFAIL now', 'job-rounds-fail');
  assert.equal(result.status, 'failed');
  assert.equal(result.error?.code, 'agent_failed');
  assert.equal(result.error?.message, 'The notice broke something');
  assert.match(result.error?.detail ?? '', /^The notice broke something/);
  assert.match(
    result.summary,
    /^--- Round 2 \(latest\) ---\nThe notice broke something\n/,
  );
  assert.match(result.summary, /--- Round 1 ---\nPR merged, all done\./);
});

test('a restarted runner keeps the rounds the lead finished before it', async () => {
  const { fixture, job } = await started('ROUNDSGATE now', 'job-round-restart');
  await until(
    () => job.meta.turnResult !== undefined,
    () => job.poll(),
  );
  await job.save();
  const events: Event[] = [];
  const loaded = await ClaudeJob.load(driverDeps(fixture, events), job.id);
  assert.equal(loaded.meta.turnResult?.text.startsWith('PR merged'), true);
  await writeFile(join(job.dir, 'gate'), '');
  await until(
    () => loaded.meta.state === 'done',
    () => loaded.poll(),
  );
  const result = events.at(-1);
  assert.ok(result?.type === 'job.result');
  assert.match(
    result.summary,
    /^--- Round 2 \(latest\) ---\nThat notice is a leftover background wait\.\n\n--- Round 1 ---\nPR merged, all done\./,
  );
});

const notesOn = (origin: string) => {
  try {
    return execFileSync('git', ['notes', '--ref=refs/notes/checks', 'list'], {
      cwd: origin,
      encoding: 'utf8',
    })
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(' ')[1])
      .sort();
  } catch {
    return [];
  }
};
const treeOf = (origin: string, sha: string) =>
  execFileSync('git', ['rev-parse', `${sha}^{tree}`], {
    cwd: origin,
    encoding: 'utf8',
  }).trim();

for (const delivery of ['branch', 'pr', 'direct'] as const)
  test(`after a ${delivery} delivery the runner pushes the recorded check passes`, async () => {
    const { fixture, events, job } = await started(
      'Add the feature CHECKNOTE',
      `job-notes-${delivery}`,
      delivery,
    );
    await until(
      () => job.meta.state === 'done',
      () => job.poll(),
    );
    const result = events.at(-1);
    assert.ok(result?.type === 'job.result');
    assert.equal(result.pushed, true);
    assert.equal(result.delivery?.error, undefined);
    assert.deepEqual(notesOn(fixture.origin), [
      treeOf(fixture.origin, result.headSha!),
    ]);
  });

test('the runner merges check passes that origin already has before pushing', async () => {
  const { fixture, events, job } = await started(
    'Add the feature CHECKNOTE REMOTENOTE',
    'job-notes-merge',
  );
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  const result = events.at(-1);
  assert.ok(result?.type === 'job.result');
  assert.equal(result.delivery?.error, undefined);
  assert.deepEqual(
    notesOn(fixture.origin),
    [
      treeOf(fixture.origin, result.headSha!),
      treeOf(fixture.origin, `${result.headSha!}~1`),
    ].sort(),
  );
});

test('a project without recorded check passes gets no notes pushed', async () => {
  const { fixture, events, job } = await started(
    'Add the feature',
    'job-notes-none',
  );
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  assert.equal(events.at(-1)?.type, 'job.result');
  assert.deepEqual(notesOn(fixture.origin), []);
});

test('a refused notes push is noted but the job stays delivered', async () => {
  const { fixture, events, job } = await started(
    'Add the feature CHECKNOTE NOTESREJECT',
    'job-notes-refused',
  );
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  const result = events.at(-1);
  assert.ok(result?.type === 'job.result');
  assert.equal(result.status, 'done');
  assert.equal(result.pushed, true);
  assert.match(
    result.delivery?.error ?? '',
    /could not push refs\/notes\/checks[\s\S]*notes refused/,
  );
  assert.deepEqual(notesOn(fixture.origin), []);
});
