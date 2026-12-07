#!/usr/bin/env node
// A fake `claude -p --output-format stream-json`: the prompt picks the behaviour.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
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
  JSON.stringify({ args, prompt }) + '\n',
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

if (prompt.includes('ASK')) {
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
} else if (prompt.includes('QUOTA')) {
  out({
    type: 'rate_limit_event',
    rate_limit_info: {
      status: 'rejected',
      resetsAt: Math.floor(Date.now() / 1000) + 1,
    },
  });
  result('Claude usage limit reached', true);
} else if (prompt.includes('SLEEP')) {
  say('Starting a long task', true);
  writeFileSync('unsaved.txt', 'work in progress\n');
  execFileSync('sleep', ['60']);
  result('never');
} else if (prompt.includes('PROGRESS')) {
  say('Reading the code first', true);
  appendFileSync(
    join(dir, 'mcp.jsonl'),
    JSON.stringify({ tool: 'progress', text: 'Half way', at: Date.now() }) +
      '\n',
  );
  say('Commentary after progress', true);
  result('Finished.');
} else {
  say('Editing the files', true);
  writeFileSync('feature.txt', `answer: ${prompt.trim()}\n`);
  execFileSync('git', ['add', 'feature.txt']);
  execFileSync('git', ['commit', '-q', '-m', 'feat: add the feature']);
  result('Added the feature.\n\n## Tests\nall 3 tests passed');
}
