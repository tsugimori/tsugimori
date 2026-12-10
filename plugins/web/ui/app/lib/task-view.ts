import type {
  AdminTask,
  AdminTaskRecord,
  AdminToolCall,
  AdminTrace,
  TaskEvent,
} from '@tsugimori/plugin-sdk';

import type { Tone } from './status.ts';

/** `+4.1s` from the task start, or `+2m 05s` past a minute. */
export function offset(ms: number) {
  const tenths = Math.round(Math.max(0, ms) / 100);
  if (tenths < 600) return `+${(tenths / 10).toFixed(1)}s`;
  const total = Math.round(tenths / 10);
  return `+${Math.floor(total / 60)}m ${String(total % 60).padStart(2, '0')}s`;
}

export function toolTone(tool: AdminToolCall): Tone {
  switch (tool.status) {
    case 'ok':
      return 'ok';
    case 'error':
      return 'bad';
    case 'denied':
      return 'warn';
    case 'pending-approval':
      return 'wait';
    default:
      return tool.endedAt === null ? 'run' : 'neutral';
  }
}

export function outcomeTone(kind: string | undefined): Tone {
  switch (kind) {
    case 'delivered':
      return 'ok';
    case 'silent':
      return 'wait';
    case 'failed':
    case 'no-agent':
      return 'bad';
    default:
      return 'neutral';
  }
}

/** A span as a share of a window, in percent. */
export function place(
  startedAt: number,
  endedAt: number,
  start: number,
  wall: number,
) {
  const clamp = (at: number) => Math.min(wall, Math.max(0, at - start));
  const from = clamp(startedAt);
  return {
    left: (from * 100) / wall,
    width: (Math.max(0, clamp(endedAt) - from) * 100) / wall,
  };
}

/** Round tick marks for a window, in seconds. */
export function ticks(wallMs: number) {
  const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  const seconds = wallMs / 1000;
  const step = steps.find((value) => seconds / value <= 5) ?? 1200;
  const result: number[] = [];
  for (let at = 0; at <= seconds + 1e-9; at += step) result.push(at);
  return result.map((at) => ({
    label: (Number.isInteger(at) ? at : at.toFixed(1)) + 's',
    left: (at * 1000 * 100) / wallMs,
  }));
}

type Span = AdminTrace['spans'][number];

/** Trace spans in tree order with their depth. */
export function spanTree(spans: readonly Span[]) {
  const sorted = [...spans].sort((a, b) => a.startedAt - b.startedAt);
  const ids = new Map(
    sorted.flatMap((span) =>
      span.id == null ? [] : [[span.id, span] as const],
    ),
  );
  const children = new Map<Span | undefined, Span[]>();
  for (const span of sorted) {
    const id = span.parentId ?? span.attrs.parentSpanId;
    const parent =
      typeof id === 'string' || typeof id === 'number'
        ? ids.get(id)
        : undefined;
    const group = children.get(parent) ?? [];
    group.push(span);
    children.set(parent, group);
  }
  const seen = new Set<Span>();
  const ordered: { depth: number; span: Span }[] = [];
  function visit(span: Span, depth: number) {
    if (seen.has(span)) return;
    seen.add(span);
    ordered.push({ depth, span });
    for (const child of children.get(span) ?? []) visit(child, depth + 1);
  }
  for (const span of children.get(undefined) ?? []) visit(span, 0);
  for (const span of sorted) visit(span, 0);
  return ordered;
}

/** Diff lines with their kind for coloring. */
export function diffLines(diff: string) {
  return diff.split('\n').map((text) => ({
    text,
    kind:
      text.startsWith('+') && !text.startsWith('+++')
        ? 'add'
        : text.startsWith('-') && !text.startsWith('---')
          ? 'del'
          : text.startsWith('@@')
            ? 'hunk'
            : 'same',
  }));
}

/** Sent message IDs with whether each was progress, a mid-turn message or the reply. */
export function sentMessages(record: AdminTaskRecord) {
  const kinds = new Map<string, 'progress' | 'intermediate'>();
  for (const event of record.events) {
    if (event.kind === 'progress') kinds.set(event.data.messageId, 'progress');
    if (event.kind === 'delivery' && event.data.intermediate)
      kinds.set(event.data.messageId, 'intermediate');
  }
  const final = (record.outcome?.delivery?.parts ?? []).flatMap(
    ({ messageId, ok }) => (ok && messageId ? [messageId] : []),
  );
  return [
    ...[...kinds].map(([id, kind]) => ({ id, kind })),
    ...final
      .filter((id) => !kinds.has(id))
      .map((id) => ({ id, kind: 'reply' as const })),
  ];
}

/** Events of the execution log; browser egress has its own section. */
export function logEvents(events: readonly TaskEvent[]) {
  return events.filter(
    ({ kind }) =>
      kind !== 'browser-egress' && kind !== 'browser-egress-overflow',
  );
}

export function taskStart(task: AdminTask) {
  return task.startedAt ?? task.createdAt;
}
