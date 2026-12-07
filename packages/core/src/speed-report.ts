import type { SpeedTurnRecord, Store, TraceSpan } from '@tsugimori/storage';

import { agentTiming } from './agent-timing.ts';

/** First visible feedback must follow each message within this time. */
export const firstFeedbackTargetMs = 1_000;
/** The 95th percentile of framework time must stay under this time. */
export const frameworkTargetMs = 500;
/** Turns listed in the slowest and late-feedback lists. */
const listedTurns = 10;

/** Spans whose start or end the user sees as the first reaction to a message. */
const feedbackStarts = new Set(['outbound.typing']);
const feedbackSends = new Set([
  'outbound.send',
  'outbound.send_media',
  'outbound.progress_send',
  'outbound.agent_reaction',
  // A queued task's typing, reaction or queued text, unless it could show none.
  'task.queued_feedback',
]);

/**
 * Time that is not the framework's own work. Tool calls run inside agent
 * runs, so they are part of the model span here and split out by agentTiming.
 */
const spanKinds = new Map<string, SpanKind>([
  ['task.queue', 'queue'],
  ['agent.run', 'model'],
  ['task.classified', 'model'],
  ['agent.first_text', 'model'],
  ['agent.compaction', 'model'],
  ['summary.update', 'model'],
  ['agent.tool', 'tool'],
  ['tool.run', 'tool'],
  ['web.download', 'tool'],
  ['web.media', 'tool'],
  ['outbound.send', 'platform'],
  ['outbound.send_media', 'platform'],
  ['outbound.progress_send', 'platform'],
  ['outbound.fetch_image', 'platform'],
  ['outbound.fetch_audio', 'platform'],
  ['outbound.agent_reaction', 'platform'],
  ['outbound.secret', 'platform'],
  ['approval.request', 'platform'],
  ['approval.reaction', 'platform'],
  ['task.queue_reaction', 'platform'],
  ['approval.expired', 'platform'],
  ['media.prepare', 'platform'],
]);

type SpanKind = 'framework' | 'model' | 'platform' | 'queue' | 'tool';

export interface SpeedDistribution {
  max: number | null;
  p50: number | null;
  p95: number | null;
  samples: number;
}

export interface SpeedTurn {
  chat: string;
  firstFeedbackMs: number | null;
  frameworkMs: number;
  modelMs: number;
  platformMs: number;
  queueMs: number;
  receivedAt: number;
  taskId: string;
  toolCalls: number;
  toolsMs: number;
  totalMs: number;
}

/** Nearest-rank percentiles, rounded to whole milliseconds. */
export function speedDistribution(
  samples: readonly (number | null)[],
): SpeedDistribution {
  const values = samples
    .filter((value) => value !== null)
    .sort((a, b) => a - b);
  const at = (percentile: number) => {
    const value = values[Math.ceil(percentile * values.length) - 1];
    return value === undefined ? null : Math.round(value);
  };
  return { samples: values.length, p50: at(0.5), p95: at(0.95), max: at(1) };
}

/** Total length of the intervals inside [from, to], counting overlaps once. */
function coveredMs(
  intervals: readonly { endedAt: number; startedAt: number }[],
  from: number,
  to: number,
) {
  let covered = 0;
  let until = from;
  for (const { startedAt, endedAt } of [...intervals].sort(
    (a, b) => a.startedAt - b.startedAt,
  )) {
    const start = Math.max(startedAt, until);
    const end = Math.min(endedAt, to);
    if (end <= start) continue;
    covered += end - start;
    until = end;
  }
  return covered;
}

function toolCallCount(spans: readonly TraceSpan[]) {
  const seqs = new Set<number>();
  let unnumbered = 0;
  for (const { attrs, name } of spans) {
    if (spanKinds.get(name) !== 'tool') continue;
    if (typeof attrs.toolCallSeq === 'number') seqs.add(attrs.toolCallSeq);
    else unnumbered++;
  }
  return seqs.size + unnumbered;
}

function measureTurn(turn: SpeedTurnRecord, spans: readonly TraceSpan[]) {
  const { receivedAt, finishedAt } = turn;
  const feedbackAt = Math.min(
    ...spans.flatMap(({ attrs, name, startedAt, endedAt, status }) =>
      feedbackStarts.has(name)
        ? [startedAt]
        : feedbackSends.has(name) &&
            status === 'ok' &&
            attrs.feedback !== 'none'
          ? [endedAt]
          : [],
    ),
  );
  const of = (kinds: readonly SpanKind[]) =>
    spans.filter(({ name }) => kinds.includes(spanKinds.get(name)!));
  const totalMs = Math.max(0, finishedAt - receivedAt);
  const queueMs = coveredMs(of(['queue']), receivedAt, finishedAt);
  const external = coveredMs(
    of(['queue', 'model', 'platform']),
    receivedAt,
    finishedAt,
  );
  const timing = agentTiming(spans, new Map());
  const platformMs = coveredMs(of(['platform']), receivedAt, finishedAt);
  return {
    chat: `${turn.adapterId}/${turn.chatId}`,
    taskId: turn.id,
    receivedAt,
    totalMs,
    firstFeedbackMs: Number.isFinite(feedbackAt)
      ? Math.max(0, feedbackAt - receivedAt)
      : null,
    frameworkMs: totalMs - external,
    queueMs,
    platformMs,
    modelMs: timing?.modelMs ?? 0,
    toolsMs: timing?.toolMs ?? 0,
    toolCalls: toolCallCount(spans),
  } satisfies SpeedTurn;
}

const toolCallGroups = [
  { label: '0', min: 0, max: 0 },
  { label: '1-2', min: 1, max: 2 },
  { label: '3-5', min: 3, max: 5 },
  { label: '6+', min: 6, max: Infinity },
] as const;

function modelRuns(spans: readonly TraceSpan[]) {
  const groups = new Map<
    string,
    {
      agentId: string;
      firstText: number[];
      model: string;
      purpose: string;
      total: number[];
    }
  >();
  for (const { attrs, durationMs, name } of spans) {
    if (name !== 'agent.run' && name !== 'agent.first_text') continue;
    const agentId = String(attrs.agentId ?? '?');
    const model = String(attrs.resolvedModel ?? attrs.model ?? '?');
    const purpose = String(attrs.purpose ?? 'reply');
    const key = JSON.stringify([agentId, model, purpose]);
    let group = groups.get(key);
    if (!group) {
      group = { agentId, model, purpose, firstText: [], total: [] };
      groups.set(key, group);
    }
    (name === 'agent.run' ? group.total : group.firstText).push(durationMs);
  }
  return [...groups.values()]
    .map(({ firstText, total, ...group }) => ({
      ...group,
      runs: total.length,
      firstText: speedDistribution(firstText),
      total: speedDistribution(total),
    }))
    .sort(
      (a, b) =>
        b.runs - a.runs ||
        a.agentId.localeCompare(b.agentId) ||
        a.model.localeCompare(b.model) ||
        a.purpose.localeCompare(b.purpose),
    );
}

function stages(spans: readonly TraceSpan[]) {
  const byName = Map.groupBy(spans, ({ name }) => name);
  return [...byName]
    .map(([name, spans]) => ({
      name,
      kind: spanKinds.get(name) ?? ('framework' as SpanKind),
      ...speedDistribution(spans.map(({ durationMs }) => durationMs)),
    }))
    .filter(({ max }) => max !== null && max > 0)
    .sort(
      (a, b) => (b.p95 ?? 0) - (a.p95 ?? 0) || a.name.localeCompare(b.name),
    );
}

/**
 * Measures answered turns against the speed targets: the first visible
 * feedback after a message, and framework time, which is the time from
 * receiving the message to finishing the task minus queue waits, agent runs
 * (model and tools), and platform calls. Model times are listed per model
 * for comparison only.
 */
export function buildSpeedReport(
  { spans, turns }: ReturnType<Store['listSpeedTurns']>,
  period: { days: number; since: number; until: number },
) {
  const spansByTask = Map.groupBy(spans, ({ attrs }) => String(attrs.taskId));
  const measured = turns.map((turn) =>
    measureTurn(turn, spansByTask.get(turn.id) ?? []),
  );
  const firstFeedback = speedDistribution(
    measured.map(({ firstFeedbackMs }) => firstFeedbackMs),
  );
  const framework = speedDistribution(
    measured.map(({ frameworkMs }) => frameworkMs),
  );
  const turnSpans = turns.flatMap(({ id }) => spansByTask.get(id) ?? []);
  return {
    ...period,
    turns: measured.length,
    targets: {
      firstFeedback: {
        targetMs: firstFeedbackTargetMs,
        ...firstFeedback,
        noFeedback: measured.filter(
          ({ firstFeedbackMs }) => firstFeedbackMs === null,
        ).length,
        over: measured.filter(
          ({ firstFeedbackMs }) =>
            firstFeedbackMs !== null && firstFeedbackMs > firstFeedbackTargetMs,
        ).length,
        met:
          firstFeedback.max === null
            ? null
            : firstFeedback.max <= firstFeedbackTargetMs,
      },
      framework: {
        targetMs: frameworkTargetMs,
        ...framework,
        over: measured.filter(
          ({ frameworkMs }) => frameworkMs >= frameworkTargetMs,
        ).length,
        met: framework.p95 === null ? null : framework.p95 < frameworkTargetMs,
      },
    },
    queue: speedDistribution(measured.map(({ queueMs }) => queueMs)),
    byToolCalls: toolCallGroups.map(({ label, min, max }) => {
      const group = measured.filter(
        ({ toolCalls }) => toolCalls >= min && toolCalls <= max,
      );
      const of = (
        metric:
          'frameworkMs' | 'modelMs' | 'platformMs' | 'toolsMs' | 'totalMs',
      ) => speedDistribution(group.map((turn) => turn[metric]));
      return {
        toolCalls: label,
        turns: group.length,
        total: of('totalMs'),
        model: of('modelMs'),
        tools: of('toolsMs'),
        platform: of('platformMs'),
        framework: of('frameworkMs'),
      };
    }),
    models: modelRuns(turnSpans),
    stages: stages(turnSpans),
    slowest: measured
      .toSorted((a, b) => b.totalMs - a.totalMs)
      .slice(0, listedTurns)
      .map(rounded),
    lateFeedback: measured
      .filter(
        ({ firstFeedbackMs }) =>
          firstFeedbackMs === null || firstFeedbackMs > firstFeedbackTargetMs,
      )
      .toSorted(
        (a, b) =>
          (b.firstFeedbackMs ?? Infinity) - (a.firstFeedbackMs ?? Infinity),
      )
      .slice(0, listedTurns)
      .map(rounded),
  };
}

function rounded(turn: SpeedTurn): SpeedTurn {
  return {
    ...turn,
    frameworkMs: Math.round(turn.frameworkMs),
    modelMs: Math.round(turn.modelMs),
    platformMs: Math.round(turn.platformMs),
    queueMs: Math.round(turn.queueMs),
    toolsMs: Math.round(turn.toolsMs),
  };
}

export type SpeedReport = ReturnType<typeof buildSpeedReport>;
