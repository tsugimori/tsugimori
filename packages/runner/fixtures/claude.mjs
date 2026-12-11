#!/usr/bin/env node
// A fake `claude -p --output-format stream-json`: the prompt picks the behaviour.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('9.9.9 (Claude Code)');
  process.exit(0);
}
const prompt = readFileSync(0, 'utf8');
const dir = process.env.TSUGIMORI_JOB_DIR;
appendFileSync(
  join(dir, 'calls.jsonl'),
  JSON.stringify({
    args,
    artifact: process.env.CLAUDE_CODE_ARTIFACT,
    bgWaitCeiling: process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS,
    token: process.env.CLAUDE_CODE_OAUTH_TOKEN,
    prompt,
    tmpdir: process.env.TMPDIR,
  }) + '\n',
);
const resume = args.indexOf('--resume');
const session = resume >= 0 ? args[resume + 1] : 'session-1';
const out = (line) => process.stdout.write(JSON.stringify(line) + '\n');
out({ type: 'system', subtype: 'init', session_id: session });
const say = (text, tool = false) =>
  out({
    type: 'assistant',
    message: {
      content: [
        { type: 'text', text },
        ...(tool
          ? [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }]
          : []),
      ],
    },
  });
const result = (text, isError = false) =>
  out({
    type: 'result',
    subtype: isError ? 'error_during_execution' : 'success',
    is_error: isError,
    result: text,
    session_id: session,
  });

if (prompt.includes('SUPPLEMENT')) {
  // Makes tool calls, each followed by the lead's PostToolUse hook from
  // --settings as Claude Code runs it, until the hook hands over a
  // supplement; SUPPLEMENTSUB first makes a subagent's call, whose hook must
  // leave the supplement for the lead. SUPPLEMENTEND instead ends its turn
  // once the gate file exists, without another tool call.
  if (prompt.includes('SUPPLEMENTEND')) {
    say('Working', true);
    while (!existsSync(join(dir, 'gate'))) execFileSync('sleep', ['0.05']);
    result('Done before the supplement arrived.');
  } else {
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    const hook = settings.hooks.PostToolUse[0].hooks[0].command;
    // While no supplement waits, the hook exits without reading its input,
    // so writing it can fail with EPIPE; like Claude Code, that is not the
    // hook failing. Anything else, or a non-zero status, is.
    const call = (input) => {
      const run = spawnSync('sh', ['-c', hook], {
        input: JSON.stringify(input),
        encoding: 'utf8',
      });
      if ((run.error && run.error.code !== 'EPIPE') || run.status !== 0)
        throw new Error(`The hook failed: ${run.stderr}`, { cause: run.error });
      return run.stdout;
    };
    let context;
    while (!context) {
      say('Working', true);
      if (prompt.includes('SUPPLEMENTSUB')) {
        const sub = call({ tool_name: 'Bash', agent_id: 'a1' });
        if (sub) appendFileSync(join(dir, 'subagent-got.txt'), sub);
      }
      const output = call({ tool_name: 'Bash' });
      context =
        output && JSON.parse(output).hookSpecificOutput.additionalContext;
      if (!context) execFileSync('sleep', ['0.05']);
    }
    writeFileSync(join(dir, 'lead-got.txt'), context);
    appendFileSync(
      join(dir, 'mcp.jsonl'),
      JSON.stringify({
        tool: 'progress',
        text: 'Got a supplement; adjusting',
        at: Date.now(),
      }) + '\n',
    );
    result(`Adjusted to the supplement:\n${context}`);
  }
} else if (prompt.includes('PAUSE')) {
  // Works until the job's pause file appears, as the tool hook would refuse
  // its next call, and ends the turn; PAUSEASK asks its own question first.
  say('Starting the change', true);
  writeFileSync('wip.txt', 'work in progress\n');
  while (!existsSync(join(dir, 'pause'))) execFileSync('sleep', ['0.05']);
  if (prompt.includes('PAUSEASK'))
    appendFileSync(
      join(dir, 'mcp.jsonl'),
      JSON.stringify({
        tool: 'ask',
        question: 'Which colour?',
        at: Date.now(),
      }) + '\n',
    );
  result('Stopped where the pause found me.');
} else if (prompt.includes('ASK')) {
  say('Need a decision', true);
  appendFileSync(
    join(dir, 'mcp.jsonl'),
    JSON.stringify({
      tool: 'ask',
      question: 'Which colour?',
      options: ['red', 'blue'],
      at: Date.now(),
    }) + '\n',
  );
  result('Waiting for an answer.');
} else if (prompt.includes('QUOTAFAR') || existsSync(join(dir, 'limited'))) {
  // A limit reported to reset in 5 days that holds, for this and every later
  // call, until the test removes the `limited` file in the job directory.
  writeFileSync(join(dir, 'limited'), '');
  limitReached(Math.floor(Date.now() / 1000) + 5 * 86_400);
} else if (prompt.includes('QUOTA')) {
  limitReached(Math.floor(Date.now() / 1000) + 1);
} else if (prompt.includes('SLEEP')) {
  say('Starting a long task', true);
  writeFileSync('unsaved.txt', 'work in progress\n');
  execFileSync('sleep', ['60']);
  result('never');
} else if (prompt.includes('PROGRESS')) {
  // PROGRESSGATE waits for the gate file in the job directory before it
  // calls the progress tool, so the commentary before it is seen first.
  say('Reading the code first', true);
  if (prompt.includes('PROGRESSGATE'))
    while (!existsSync(join(dir, 'gate'))) execFileSync('sleep', ['0.05']);
  appendFileSync(
    join(dir, 'mcp.jsonl'),
    JSON.stringify({ tool: 'progress', text: 'Half way', at: Date.now() }) +
      '\n',
  );
  say('Commentary after progress', true);
  result('Finished.');
} else if (prompt.includes('ROUNDS')) {
  // Several rounds in one process, as when a background task's notice or a
  // scheduled wake-up starts another: the full report comes in round 1 (or
  // the last round with LATEFULL), then short ones. ROUNDS3 runs three,
  // ROUNDSFAIL ends with an error, ROUNDSGATE waits for the gate file in the
  // job directory before round 2.
  say('Editing the files', true);
  commitFeature();
  deliver();
  const full = 'PR merged, all done.\n\n## Tests\nall 3 tests passed';
  result(prompt.includes('LATEFULL') ? 'Waiting for the checks.' : full);
  if (prompt.includes('ROUNDSGATE'))
    while (!existsSync(join(dir, 'gate'))) execFileSync('sleep', ['0.05']);
  if (prompt.includes('ROUNDS3')) {
    say('Checking the background task');
    result('Still waiting on CI.\n\nTests: 1 test failed');
  }
  say('A background notice');
  if (prompt.includes('ROUNDSFAIL')) result('The notice broke something', true);
  else
    result(
      prompt.includes('LATEFULL')
        ? 'Checks passed.\n\n## Tests\nall 5 tests passed'
        : 'That notice is a leftover background wait.',
    );
} else {
  out({
    type: 'rate_limit_event',
    rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour' },
  });
  say('Editing the files', true);
  commitFeature();
  recordCheck();
  deliver();
  result('Added the feature.\n\n## Tests\nall 3 tests passed');
}

// A request the usage limit rejects, as the CLI reports it.
function limitReached(resetsAt) {
  out({
    type: 'rate_limit_event',
    rate_limit_info: { status: 'rejected', resetsAt },
  });
  out({
    type: 'assistant',
    message: {
      content: [{ type: 'text', text: 'Claude usage limit reached' }],
    },
    error: 'rate_limit',
  });
  result('Claude usage limit reached', true);
}

// Commits feature.txt in the job's worktree.
function commitFeature() {
  // A tool's cache, like jiti's under a lint run.
  writeFileSync(join(process.env.TMPDIR, 'cache.mjs'), 'export {};\n');
  writeFileSync('feature.txt', `answer: ${prompt.trim()}\n`);
  execFileSync('git', ['add', 'feature.txt']);
  // BYPASS and NOVERIFY commit without the co-author hook acting, like a
  // lead that committed around it.
  const bypass = prompt.includes('BYPASS') || prompt.includes('NOVERIFY');
  const withoutCoAuthor = { ...process.env };
  delete withoutCoAuthor.TSUGIMORI_CO_AUTHOR;
  execFileSync('git', ['commit', '-q', '-m', 'feat: add the feature'], {
    env: bypass ? withoutCoAuthor : process.env,
  });
}

// CHECKNOTE records a full check pass of the head's tree, as `pnpm check`
// does. REMOTENOTE first puts another pass on origin, as another host would;
// NOTESREJECT makes origin refuse notes.
function recordCheck() {
  if (!prompt.includes('CHECKNOTE')) return;
  const git = (...gitArgs) =>
    execFileSync('git', gitArgs, { encoding: 'utf8' }).trim();
  const ref = 'refs/notes/checks';
  const origin = new URL(git('remote', 'get-url', 'origin')).pathname;
  if (prompt.includes('REMOTENOTE')) {
    git('notes', `--ref=${ref}`, 'add', '-m', 'remote pass', 'HEAD~1^{tree}');
    git('push', '-q', '--no-verify', 'origin', `${ref}:${ref}`);
    git('update-ref', '-d', ref);
  }
  if (prompt.includes('NOTESREJECT')) {
    const hook = join(origin, 'hooks', 'pre-receive');
    writeFileSync(
      hook,
      '#!/bin/sh\nif grep -q refs/notes/; then echo "notes refused" >&2; exit 1; fi\n',
    );
    chmodSync(hook, 0o755);
  }
  git('notes', `--ref=${ref}`, 'add', '-m', 'pnpm check passed', 'HEAD^{tree}');
}

// Delivers like a lead following rules.md: the mode decides what is pushed.
function deliver() {
  if (prompt.includes('NODELIVERY')) return;
  const rules = readFileSync(join(dir, 'rules.md'), 'utf8');
  const mode = /Delivery mode `(\w+)`/.exec(rules)?.[1];
  const git = (...gitArgs) =>
    execFileSync('git', gitArgs, { encoding: 'utf8' }).trim();
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
  git('fetch', '-q', 'origin');
  const base = git('rev-parse', 'origin/main');
  const report = (entry) =>
    appendFileSync(
      join(dir, 'mcp.jsonl'),
      JSON.stringify({ tool: 'delivery', at: Date.now(), ...entry }) + '\n',
    );
  if (prompt.includes('DENIED')) {
    report({
      error:
        'ERROR: Permission to owner/app.git denied to deploy key\nfatal: Could not read from remote repository.',
    });
    return;
  }
  if (mode === 'direct') {
    git('rebase', '-q', 'origin/main');
    git(
      'push',
      '-q',
      ...(prompt.includes('NOVERIFY') ? ['--no-verify'] : []),
      'origin',
      'HEAD:refs/heads/main',
    );
    report({ ref: 'main', sha: git('rev-parse', 'HEAD'), base });
    return;
  }
  const sha = git('rev-parse', 'HEAD');
  // NOPUSH reports a commit that only the worktree has.
  if (prompt.includes('NOPUSH')) {
    report({ ref: branch, sha, base });
    return;
  }
  // A refused push is reported with git's error, as rules.md asks.
  try {
    execFileSync(
      'git',
      [
        'push',
        '-q',
        ...(prompt.includes('NOVERIFY') ? ['--no-verify'] : []),
        'origin',
        `HEAD:refs/heads/${branch}`,
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } catch (error) {
    report({ error: String(error.stderr).trim() });
    return;
  }
  // What the platform may do before the runner checks: MERGED merges the
  // branch into main; then DELETED deletes the branch and REWOUND resets it
  // to the old main, so it no longer has the commit.
  if (prompt.includes('MERGED')) {
    const merge = git(
      'commit-tree',
      `${sha}^{tree}`,
      '-p',
      base,
      '-p',
      sha,
      '-m',
      'Merge pull request #7',
    );
    git('push', '-q', '--no-verify', 'origin', `${merge}:refs/heads/main`);
  }
  if (prompt.includes('DELETED'))
    git('push', '-q', '--no-verify', 'origin', '--delete', branch);
  if (prompt.includes('REWOUND'))
    git(
      'push',
      '-q',
      '--no-verify',
      '-f',
      'origin',
      `${base}:refs/heads/${branch}`,
    );
  report({
    // Some leads report the full ref name instead of the branch.
    ref: prompt.includes('FULLREF') ? `refs/heads/${branch}` : branch,
    sha,
    base,
    ...(mode === 'pr' && { url: 'https://github.com/owner/app/pull/7' }),
  });
}
