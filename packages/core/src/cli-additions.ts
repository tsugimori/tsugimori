import type {
  AdminTaskRecord,
  AgentCliAdditionsRequest,
  AgentConnector,
  CliAdditionsRecord,
  TaskEvent,
} from '@tsugimori/plugin-sdk';
import type { Store } from '@tsugimori/storage';

import { createHash } from 'node:crypto';

import type { Logger } from './hooks.ts';
import type { TaskRecorder } from './task-recorder.ts';

import { describeError } from './errors.ts';

/** Earlier tasks of the chat searched for the previous turn of the session. */
const previousTurnLimit = 50;

interface Dependencies {
  log: Logger;
  redact(text: string): string;
  store: Pick<Store, 'recentCliAdditions' | 'saveContextBlob'>;
}

/**
 * Read what the agent CLI added to a finished turn and record it as a
 * `cli-additions` event. Runs after the reply, so it never delays one.
 */
export async function recordCliAdditions(
  { log, redact, store }: Dependencies,
  task: { adapterId: string; chatId: string; createdAt: number; id: string },
  agent: Pick<AgentConnector, 'readCliAdditions'>,
  request: AgentCliAdditionsRequest & { previousSessionId?: string },
  recorder: Pick<TaskRecorder, 'event'>,
) {
  if (!agent.readCliAdditions) return;
  const { previousSessionId, ...read } = request;
  let error: string | undefined;
  let additions: Awaited<ReturnType<typeof agent.readCliAdditions>> = [];
  try {
    additions = await agent.readCliAdditions(read);
  } catch (cause) {
    error = describeError(cause, redact);
    log({
      level: 'warn',
      event: 'agent.cli_additions_failed',
      taskId: task.id,
      error,
    });
  }
  const sessions = new Set([request.sessionId, previousSessionId]);
  const earlier = store
    .recentCliAdditions(task, task.createdAt, previousTurnLimit)
    .filter(({ data }) => sessions.has(data.sessionId));
  const previous = earlier[0];
  const seen = new Map<string, { taskId: string; turn: number }>();
  const known = earlier.find(({ data }) => data.error === undefined);
  for (const segment of known?.data.segments ?? [])
    seen.set(
      segment.sha256,
      segment.from ?? { taskId: known!.taskId, turn: known!.data.turn },
    );
  const segments: CliAdditionsRecord['segments'] = [];
  const hashes = new Set<string>();
  for (const { location, text } of additions) {
    const content = redact(text);
    const sha256 = createHash('sha256').update(content).digest('hex');
    if (hashes.has(sha256)) continue;
    hashes.add(sha256);
    store.saveContextBlob(sha256, content);
    const from = seen.get(sha256);
    segments.push({ location, sha256, ...(from && { from }) });
  }
  recorder.event({
    kind: 'cli-additions',
    data: {
      sessionId: request.sessionId,
      turn: (previous?.data.turn ?? 0) + 1,
      segments,
      ...(error !== undefined && { error }),
    },
  });
}

/** The admin view of a task's CLI additions, with each segment's text. */
export function cliAdditionsView(
  store: Pick<Store, 'contextBlob'>,
  events: readonly TaskEvent[],
): AdminTaskRecord['cliAdditions'] {
  const event = events.findLast(({ kind }) => kind === 'cli-additions');
  if (event?.kind !== 'cli-additions') return;
  const { error, segments, turn } = event.data;
  if (!segments.length && error === undefined) return;
  return {
    turn,
    ...(error !== undefined && { error }),
    segments: segments.map((segment) => {
      const text = store.contextBlob(segment.sha256);
      return {
        ...segment,
        ...(text !== undefined &&
          createHash('sha256').update(text).digest('hex') ===
            segment.sha256 && { text }),
      };
    }),
  };
}
