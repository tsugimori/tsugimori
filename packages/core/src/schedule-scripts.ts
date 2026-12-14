import type { Config } from '@tsugimori/config';
import type { RunResult } from '@tsugimori/plugin-sdk';
import type {
  ScheduleRecord,
  ScheduleRun,
  ScheduleScriptOutcome,
} from '@tsugimori/storage';

import { scheduleRef } from '@tsugimori/scheduler';

import { describeErrorForModel } from './errors.ts';
import { systemMessages } from './system-messages.ts';

/** How long one script run may take before it counts as failed. */
export const scriptTimeoutMs = 60_000;
/** Failed runs in a row after which the chat gets one failure notice. */
export const scriptFailureThreshold = 2;
const recordLimit = 4_000;
const stderrLines = 5;

type ScriptAction = Extract<ScheduleRecord['action'], { kind: 'script' }>;
type Delivery = 'delivery-unknown' | 'failed' | 'sent' | 'skipped';

export interface ScheduleScriptDependencies {
  /** Whether the schedule may still deliver, checked again before each send. */
  authorized(): boolean;
  /** Text that starts the output of a late run, such as the delay note. */
  delayNote: string;
  locale: Config['locale'];
  log(event: string, error: unknown): void;
  /** The outcome of the latest earlier run of this schedule. */
  previous(): ScheduleScriptOutcome | undefined;
  redact(text: string): string;
  run(
    argv: string[],
    options: { owner: string; signal: AbortSignal; timeoutMs: number },
  ): Promise<RunResult & { deniedHosts?: string[] }>;
  /** Sends Markdown text to the schedule's destination. */
  send(text: string): Promise<Delivery>;
  timeoutMs?: number;
}

/** The command that runs a script action: `<interpreter> -c <code>`. */
export function scriptCommand({ code, interpreter }: ScriptAction) {
  return [interpreter, '-c', code];
}

function tail(text: string, limit = recordLimit) {
  return text.length > limit ? '…' + text.slice(-limit) : text;
}

function head(text: string, limit = recordLimit) {
  return text.length > limit ? text.slice(0, limit) + '…' : text;
}

/**
 * Runs a script schedule once without an agent turn: sends its trimmed stdout,
 * sends nothing for empty output, and does not retry a failure. After
 * {@link scriptFailureThreshold} failed runs in a row it sends one failure
 * notice, and after the next success one recovery notice. Returns the run's
 * status with the outcome to record.
 */
export async function runScheduleScript(
  schedule: ScheduleRecord,
  run: Pick<ScheduleRun, 'dueAt'>,
  deps: ScheduleScriptDependencies,
): Promise<Pick<ScheduleRun, 'script' | 'status'>> {
  const { action } = schedule;
  if (action.kind !== 'script') throw new Error('Not a script schedule');
  const m = systemMessages(deps.locale).scheduleScript;
  const timeoutMs = deps.timeoutMs ?? scriptTimeoutMs;
  const timeout = AbortSignal.timeout(timeoutMs);
  let exitCode: number | null = null;
  let stdout = '';
  let stderr = '';
  let failure: 'error' | 'exit' | 'timeout' | undefined;
  try {
    const result = await deps.run(scriptCommand(action), {
      owner: `schedule:${schedule.id}:${run.dueAt}`,
      signal: timeout,
      // The run stops on the signal; the backend's own limit is a backstop.
      timeoutMs: timeoutMs + 5_000,
    });
    exitCode = result.exitCode;
    stdout = result.stdout;
    stderr = result.stderr;
    if (result.deniedHosts?.length)
      stderr =
        (stderr.trimEnd() ? stderr.trimEnd() + '\n' : '') +
        m.deniedHosts(result.deniedHosts.join(', '));
    if (exitCode !== 0)
      failure = exitCode === null && timeout.aborted ? 'timeout' : 'exit';
  } catch (error) {
    if (timeout.aborted) failure = 'timeout';
    else {
      failure = 'error';
      stderr = describeErrorForModel(
        error instanceof Error ? error : new Error(String(error)),
        deps.redact,
      );
      deps.log('schedule.script_failed', error);
    }
  }
  stdout = deps.redact(stdout);
  stderr = deps.redact(stderr);
  const previous = deps.previous();
  const outcome: ScheduleScriptOutcome = {
    exitCode,
    failures: 0,
    notified: false,
    result: 'empty',
    stderr: tail(stderr),
    stdout: head(stdout),
  };
  const notify = async (text: string) => {
    try {
      return (await deps.send(text)) === 'sent';
    } catch (error) {
      deps.log('schedule.script_notice_failed', error);
      return false;
    }
  };
  if (failure) {
    outcome.result = failure;
    outcome.failures = (previous?.failures ?? 0) + 1;
    if (previous?.notified) {
      outcome.notified = true;
      outcome.notice = 'notified';
    } else if (outcome.failures < scriptFailureThreshold) {
      outcome.notice = 'pending';
    } else {
      const lines = stderr.trimEnd().split('\n').slice(-stderrLines).join('\n');
      const detail = [
        failure === 'timeout'
          ? m.timeout(Math.round(timeoutMs / 1000))
          : failure === 'error'
            ? m.error
            : m.exitCode(exitCode ?? -1),
        ...(lines.trim()
          ? [m.stderr, '```\n' + lines.replaceAll('```', "'''") + '\n```']
          : []),
      ].join('\n');
      if (
        deps.authorized() &&
        (await notify(
          m.failed(scheduleRef(schedule.id), outcome.failures) +
            '\n\n' +
            detail,
        ))
      ) {
        outcome.notified = true;
        outcome.notice = 'failure';
      }
    }
    return { status: 'failed', script: outcome };
  }
  const text = stdout.trim();
  let status: ScheduleRun['status'] = 'completed';
  if (text) {
    if (!deps.authorized()) return { status: 'skipped' };
    const delivery = await deps.send(deps.delayNote + text);
    if (delivery === 'skipped') return { status: 'skipped' };
    status = delivery;
    outcome.result =
      delivery === 'sent'
        ? 'sent'
        : delivery === 'failed'
          ? 'delivery-failed'
          : 'delivery-unknown';
  }
  if (previous?.notified && deps.authorized()) {
    if (await notify(m.recovered(scheduleRef(schedule.id), previous.failures)))
      outcome.notice = 'recovery';
  }
  return { status, script: outcome };
}
