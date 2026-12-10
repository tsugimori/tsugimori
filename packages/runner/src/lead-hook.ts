/**
 * The lead's `PostToolUse` hook, started by Claude Code inside the job
 * container only while the job has supplements waiting (`leadSettings`). It
 * hands every waiting supplement to the lead as additional context of the
 * tool call that just ended. It has no imports beyond Node, because only
 * this directory is mounted.
 *
 * Each supplement is a file in `<job dir>/supplements`. Taking one renames
 * it into `supplements-taken`, so parallel tool calls and the runner, which
 * takes the rest when a turn starts, never hand the same one twice; every
 * taken supplement is appended to `supplements.jsonl`, which the runner
 * reads.
 */
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
} from 'node:fs';
import { join } from 'node:path';

export const supplementPaths = {
  log: 'supplements.jsonl',
  pending: 'supplements',
  taken: 'supplements-taken',
};

/** A supplement the lead got: its ID and when (ms). */
export interface SupplementTaken {
  at: number;
  id: string;
}

/**
 * The file name of a waiting supplement: the time the runner accepted it
 * first, so they sort oldest first, then its ID.
 */
export function supplementFile(acceptedAt: number, id: string) {
  return `${String(acceptedAt).padStart(15, '0')}-${id}.md`;
}

/**
 * Takes every waiting supplement of the job in `dir`, oldest first, records
 * each in the log and returns their texts. One that another caller took
 * first is skipped.
 */
export function takeSupplements(dir: string, now = Date.now) {
  const pending = join(dir, supplementPaths.pending);
  let names: string[];
  try {
    names = readdirSync(pending)
      .filter((name) => name.endsWith('.md'))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const taken = join(dir, supplementPaths.taken);
  mkdirSync(taken, { recursive: true });
  const texts: string[] = [];
  for (const name of names) {
    try {
      renameSync(join(pending, name), join(taken, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    texts.push(readFileSync(join(taken, name), 'utf8'));
    const entry: SupplementTaken = {
      id: name.replace(/^\d+-/u, '').replace(/\.md$/u, ''),
      at: now(),
    };
    appendFileSync(
      join(dir, supplementPaths.log),
      JSON.stringify(entry) + '\n',
    );
  }
  return texts;
}

/**
 * The hook's output for its input `input` (Claude Code's hook JSON): the
 * waiting supplements as additional context, or nothing. A tool call of a
 * subagent (its input has `agent_id`) leaves them for the lead itself.
 */
export function leadHookOutput(dir: string, input: string, now = Date.now) {
  let hook: { agent_id?: unknown } = {};
  try {
    hook = JSON.parse(input) as typeof hook;
  } catch {
    // Unknown input: treat the call as the lead's own.
  }
  if (hook.agent_id !== undefined && hook.agent_id !== null) return '';
  const texts = takeSupplements(dir, now);
  if (!texts.length) return '';
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: texts.join('\n\n'),
    },
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: lead-hook <job dir>');
    process.exit(2);
  }
  process.stdout.write(leadHookOutput(dir, readFileSync(0, 'utf8')));
}
