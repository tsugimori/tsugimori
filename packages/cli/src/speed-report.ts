import type { Gateway } from '@tsugimori/core';

type SpeedReport = ReturnType<Gateway['speedReport']>;

const ms = (value: number | null) => (value === null ? '—' : `${value} ms`);
const time = (value: number) => new Date(value).toISOString();
const met = (value: boolean | null) =>
  value === null ? 'no data' : value ? 'met' : 'missed';

export function formatSpeedReport(report: SpeedReport) {
  const { firstFeedback, framework } = report.targets;
  const lines = [
    `Speed report: ${report.turns} answered turns in the last ${report.days} days (${time(report.since)} to ${time(report.until)})`,
    '',
    'Targets',
    'Metric\tTurns\tp50\tp95\tMax\tOver target\tResult',
    `First feedback, every turn within ${firstFeedback.targetMs} ms\t${firstFeedback.samples}\t${ms(firstFeedback.p50)}\t${ms(firstFeedback.p95)}\t${ms(firstFeedback.max)}\t${firstFeedback.over}\t${met(firstFeedback.met)}`,
    `Framework time, p95 under ${framework.targetMs} ms\t${framework.samples}\t${ms(framework.p50)}\t${ms(framework.p95)}\t${ms(framework.max)}\t${framework.over}\t${met(framework.met)}`,
    `Queue wait (not framework time)\t${report.queue.samples}\t${ms(report.queue.p50)}\t${ms(report.queue.p95)}\t${ms(report.queue.max)}\t\t`,
  ];
  if (firstFeedback.noFeedback)
    lines.push(
      `No typing indicator or message recorded: ${firstFeedback.noFeedback} turns.`,
    );

  lines.push(
    '',
    'Turns by tool calls (p50 / p95)',
    'Tool calls\tTurns\tTotal\tModel\tTools\tPlatform\tFramework',
    ...report.byToolCalls.map(
      ({ toolCalls, turns, total, model, tools, platform, framework }) =>
        [toolCalls, turns, total, model, tools, platform, framework]
          .map((value) =>
            typeof value === 'object'
              ? `${ms(value.p50)} / ${ms(value.p95)}`
              : value,
          )
          .join('\t'),
    ),
  );

  lines.push(
    '',
    'Models (recorded for comparison)',
    'Agent\tModel\tPurpose\tRuns\tFirst text p50\tFirst text p95\tRun p50\tRun p95',
  );
  if (!report.models.length) lines.push('No agent runs.');
  for (const {
    agentId,
    model,
    purpose,
    runs,
    firstText,
    total,
  } of report.models)
    lines.push(
      `${JSON.stringify(agentId)}\t${JSON.stringify(model)}\t${purpose}\t${runs}\t${ms(firstText.p50)}\t${ms(firstText.p95)}\t${ms(total.p50)}\t${ms(total.p95)}`,
    );

  lines.push('', 'Stages', 'Span\tKind\tCount\tp50\tp95\tMax');
  if (!report.stages.length) lines.push('No timed spans.');
  for (const { name, kind, samples, p50, p95, max } of report.stages)
    lines.push(
      `${name}\t${kind}\t${samples}\t${ms(p50)}\t${ms(p95)}\t${ms(max)}`,
    );

  for (const [title, turns] of [
    ['Slowest turns', report.slowest],
    [
      `Turns over the first-feedback target (${report.lateFeedback.length} of ${firstFeedback.over + firstFeedback.noFeedback} listed)`,
      report.lateFeedback,
    ],
  ] as const) {
    lines.push(
      '',
      title,
      'Received (UTC)\tTask\tChat\tTotal\tFirst feedback\tModel\tTools\tPlatform\tQueue\tFramework\tTool calls',
    );
    if (!turns.length) lines.push('None.');
    for (const turn of turns)
      lines.push(
        [
          time(turn.receivedAt),
          JSON.stringify(turn.taskId),
          JSON.stringify(turn.chat),
          ms(turn.totalMs),
          ms(turn.firstFeedbackMs),
          ms(turn.modelMs),
          ms(turn.toolsMs),
          ms(turn.platformMs),
          ms(turn.queueMs),
          ms(turn.frameworkMs),
          turn.toolCalls,
        ].join('\t'),
      );
  }
  return lines.join('\n');
}
