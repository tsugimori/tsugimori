/**
 * The lead's hooks, started by Claude Code inside the job container
 * (`leadSettings`). The `PostToolUse` hook runs only while the job has
 * supplements waiting and hands every one to the lead as additional context
 * of the tool call that just ended. The `Stop` hook (`--stop`) runs when the
 * lead ends a round: it marks the end (`lead-stop`) and, while the lead's
 * process waits for its own background work, hands it a supplement that
 * arrives meanwhile (`leadStopWait`). They have no imports beyond Node,
 * because only this directory is mounted.
 *
 * Each supplement is a file in `<job dir>/supplements`. Taking one renames
 * it into `supplements-taken`, so parallel tool calls and the runner, which
 * takes the rest when a turn starts, never hand the same one twice; every
 * taken supplement is appended to `supplements.jsonl`, which the runner
 * reads.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export const supplementPaths = {
  log: 'supplements.jsonl',
  pending: 'supplements',
  taken: 'supplements-taken',
};

/** Files the lead's `Stop` hook and the runner share in the job directory. */
export const stopPaths = {
  /** When the lead last ended a round (ms), written by the `Stop` hook. */
  stopped: 'lead-stop',
  /**
   * Present while the lead's process waits for the lead's own background
   * tasks or a round it scheduled, and no notice that starts its next round
   * has come. The runner keeps it fresh (`stopLimits.staleMs`).
   */
  waits: 'lead-waits',
};

export const stopLimits = {
  /**
   * How long a `Stop` hook waits for `lead-waits` to appear: the runner reads
   * the stream about once a second, so a background task started just before
   * the round ended may not be in it yet.
   */
  graceMs: 1_500,
  /** How often the hook looks for supplements and the runner's file. */
  intervalMs: 500,
  /** An older `lead-waits` means the runner stopped keeping it. */
  staleMs: 30_000,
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

/**
 * The lead's `Stop` hook. In `claude -p` it runs before the round's end
 * takes effect, so while it waits nothing else reaches the lead: it records
 * the end, then waits only while the runner's `lead-waits` says the process
 * would wait anyway, and ends as soon as a supplement arrives (code 2, the
 * supplements as its message, which Claude Code hands the lead as the
 * reason to go on), the job is paused, or `lead-waits` goes away or goes
 * stale (code 0: the round ends as usual and a background notice or a
 * scheduled round can start the next one).
 */
export async function leadStopWait(
  dir: string,
  {
    limits = stopLimits,
    now = Date.now,
    wait = (ms: number) => sleep(ms),
  }: {
    limits?: typeof stopLimits;
    now?: () => number;
    wait?: (ms: number) => Promise<unknown>;
  } = {},
): Promise<{ code: 0 | 2; message?: string }> {
  const start = now();
  writeFileSync(join(dir, stopPaths.stopped), String(start));
  for (;;) {
    if (existsSync(join(dir, 'pause'))) return { code: 0 };
    const texts = takeSupplements(dir, now);
    if (texts.length) return { code: 2, message: texts.join('\n\n') };
    let fresh = false;
    try {
      fresh =
        now() - statSync(join(dir, stopPaths.waits)).mtimeMs < limits.staleMs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (!fresh && now() - start >= limits.graceMs) return { code: 0 };
    await wait(limits.intervalMs);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: lead-hook <job dir> [--stop]');
    process.exit(2);
  }
  // Read in full first: a hook that exits before Claude Code has written its
  // input counts as failed, losing the exit code and message.
  const input = readFileSync(0, 'utf8');
  if (process.argv[3] === '--stop') {
    const { code, message } = await leadStopWait(dir);
    if (message) process.stderr.write(message);
    process.exit(code);
  }
  process.stdout.write(leadHookOutput(dir, input));
}
