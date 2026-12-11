<script setup lang="ts">
import type {
  AdminTaskRecord,
  AdminToolCall,
  AdminTrace,
  CliAdditionLocation,
  TaskEvent,
} from '@tsugimori/plugin-sdk';

import {
  Archive,
  ChevronDown,
  ChevronRight,
  Copy,
  TriangleAlert,
  ZoomOut,
} from '@lucide/vue';

import { ApiError, getJson } from '../../lib/api.ts';
import {
  chatKey,
  chatPath,
  clockSeconds,
  bytes,
  monthDay,
  number,
  platformName,
  seconds,
  stamp,
  taskTone,
} from '../../lib/format.ts';
import { cacheHit } from '../../lib/tasks.ts';
import {
  diffLines,
  logEvents,
  offset,
  outcomeTone,
  place,
  sentMessages,
  spanTree,
  taskStart,
  ticks,
  toolTone,
} from '../../lib/task-view.ts';
import { zoneName } from '../../lib/time.ts';

definePageMeta({ shell: 'ops' });
const route = useRoute();
const { locale, m, now, zone } = useConsole();
const phone = useMedia(phoneQuery);
const id = computed(() => String(route.params.id ?? ''));
const record = useApi<AdminTaskRecord>(() =>
  id.value ? '/api/task?' + new URLSearchParams({ id: id.value }) : undefined,
);
const tracing = useApi<AdminTrace>(() =>
  id.value
    ? '/api/trace?' + new URLSearchParams({ task: id.value })
    : undefined,
);
useHead({ title: () => m.value.td.title + ' ' + id.value.slice(0, 8) });

const data = computed(() => record.data.value);
const task = computed(() => data.value?.task);
const pruned = computed(() => !!data.value?.pruned);
const notFound = computed(() => record.error.value?.status === 404);
const t = computed(() => m.value.td);
const place_ = computed(() => zoneName(zone.value, locale.value));
const chatTitle = computed(
  () => tracing.data.value?.chat.title ?? task.value?.chatId ?? '',
);
const platform = computed(() =>
  tracing.data.value ? platformName(tracing.data.value.chat.platform) : '',
);
const start = computed(() => (task.value ? taskStart(task.value) : 0));
const totalMs = computed(() => {
  const current = task.value;
  if (!current) return 0;
  return (
    data.value?.timing?.totalMs ??
    Math.max(0, (current.finishedAt ?? now.value) - current.createdAt)
  );
});
const running = computed(
  () => task.value?.status === 'running' || task.value?.status === 'sending',
);
// The outcome tag next to it shows a silent reply.
const statusLabel = computed(() =>
  task.value
    ? (m.value.ops.status[task.value.status] ?? task.value.status)
    : '',
);
const outcome = computed(() => data.value?.outcome);
const sent = computed(() => (data.value ? sentMessages(data.value) : []));
const runs = computed(() => {
  const current = task.value;
  if (!current) return [];
  return current.agentRuns?.length
    ? current.agentRuns
    : [{ ...current, startedAt: start.value }];
});
const lastPrompt = computed(
  () => runs.value.findLast((run) => 'prompt' in run && run.prompt)?.prompt,
);
const compacted = computed(
  () => data.value?.events.some(({ kind }) => kind === 'compaction') ?? false,
);
const failedTools = computed(
  () =>
    task.value?.tools.filter(({ status }) => status === 'error').length ?? 0,
);
const metrics = computed(() => {
  const current = task.value;
  if (!current) return [];
  const hit = cacheHit(current);
  const ttft = data.value?.timing?.firstTokenMs;
  return [
    {
      label: t.value.metrics.start,
      value: clockSeconds(start.value, zone.value),
      sub: `${monthDay(start.value, zone.value)} · ${place_.value}`,
    },
    {
      label: t.value.metrics.total,
      value: seconds(totalMs.value, locale.value) + (running.value ? '…' : ''),
      sub:
        ttft === undefined
          ? '—'
          : t.value.firstToken(seconds(ttft, locale.value)),
    },
    {
      label: t.value.metrics.tools,
      value: String(current.tools.length),
      sub: current.tools.length
        ? failedTools.value
          ? t.value.failedTools(failedTools.value)
          : t.value.allToolsOk
        : t.value.noTools,
    },
    {
      label: t.value.metrics.tokens,
      value:
        current.inputTokens === undefined
          ? '—'
          : `${number(current.inputTokens)} / ${number(current.outputTokens ?? 0)}`,
      sub: t.value.runs(runs.value.length),
    },
    {
      label: t.value.metrics.cache,
      value: hit === undefined ? '—' : hit + '%',
      sub:
        current.cachedInputTokens === undefined
          ? '—'
          : t.value.cachedInput(number(current.cachedInputTokens)),
    },
    {
      label: t.value.metrics.context,
      value:
        current.contextTokens === undefined
          ? '—'
          : number(current.contextTokens),
      sub: compacted.value ? t.value.afterCompaction : t.value.noCompaction,
    },
  ];
});
const egress = computed(
  () =>
    data.value?.events.flatMap((event) =>
      event.kind === 'browser-egress' ? [event] : [],
    ) ?? [],
);
const egressOmitted = computed(() => {
  const event = data.value?.events.find(
    ({ kind }) => kind === 'browser-egress-overflow',
  );
  return event?.kind === 'browser-egress-overflow' ? event.data.omitted : 0;
});
const jumps = computed(() =>
  [
    { label: t.value.sections.timing, href: '#t-timing' },
    { label: t.value.sections.context, href: '#t-ctx' },
    data.value?.cliAdditions || pruned.value
      ? { label: t.value.sections.cliShort, href: '#t-cli' }
      : undefined,
    { label: t.value.sections.log, href: '#t-log' },
    {
      label: t.value.sections.netShort,
      href: '#t-net',
      n: pruned.value ? undefined : egress.value.length,
    },
    { label: t.value.sections.output, href: '#t-out' },
    { label: t.value.sections.trace, href: '#t-trace' },
  ].filter((jump) => jump !== undefined),
);

// Timing
const phases = computed(() => {
  const timing = data.value?.timing;
  if (!timing) return [];
  const total = Math.max(
    1,
    timing.totalMs,
    timing.queuedMs + timing.contextMs + timing.agentMs + timing.deliveryMs,
  );
  return (
    [
      ['queued', timing.queuedMs, 'ph-queue'],
      ['context', timing.contextMs, 'ph-context'],
      ['agent', timing.agentMs, 'ph-agent'],
      ['delivery', timing.deliveryMs, 'ph-delivery'],
    ] as const
  ).map(([key, ms, tone]) => ({
    label: t.value.phases[key],
    ms,
    tone,
    width: (ms * 100) / total,
    percent: Math.round((ms * 100) / total),
  }));
});
const wall = computed(() => Math.max(1, totalMs.value));
const timeTicks = computed(() => ticks(wall.value));
const modelLane = computed(() =>
  (task.value?.agentTiming?.modelGaps ?? []).map((gap, index) => ({
    ...place(gap.startedAt, gap.endedAt, task.value!.createdAt, wall.value),
    title: t.value.modelCall(
      index + 1,
      seconds(gap.endedAt - gap.startedAt, locale.value),
    ),
  })),
);
const toolLane = computed(() =>
  (task.value?.tools ?? []).map((tool) => ({
    ...place(
      tool.startedAt,
      tool.endedAt ?? task.value!.createdAt + wall.value,
      task.value!.createdAt,
      wall.value,
    ),
    bad: tool.status === 'error',
    title: `${tool.name} · ${tool.endedAt === null ? '…' : seconds(tool.endedAt - tool.startedAt, locale.value)}`,
  })),
);
const ttftLeft = computed(() => {
  const timing = data.value?.timing;
  if (timing?.firstTokenMs === undefined) return undefined;
  return Math.min(
    100,
    ((timing.queuedMs + timing.contextMs + timing.firstTokenMs) * 100) /
      wall.value,
  );
});
const modelMs = computed(() => task.value?.agentTiming?.modelMs);
const toolMs = computed(
  () => task.value?.agentTiming?.toolMs ?? data.value?.timing?.toolsMs,
);

// Context
const contextOpen = ref(new Set<number>());
watch(
  data,
  (value) => {
    if (!value || contextOpen.value.size) return;
    contextOpen.value = new Set(
      value.context.flatMap((block, index) =>
        block.kind === 'new' ? [index] : [],
      ),
    );
  },
  { immediate: true },
);
function toggle<T>(set: Ref<Set<T>>, key: T) {
  const next = new Set(set.value);
  if (!next.delete(key)) next.add(key);
  set.value = next;
}
/** A copy of a set with one key added or removed, for open sections. */
function flip<T>(set: Set<T>, key: T) {
  const next = new Set(set);
  if (!next.delete(key)) next.add(key);
  return next;
}
const contextChars = computed(
  () =>
    data.value?.context.reduce(
      (sum, { text }) => sum + (text?.length ?? 0),
      0,
    ) ?? 0,
);
const instructionsTag = computed(() =>
  lastPrompt.value?.instructionsChanged === undefined
    ? undefined
    : lastPrompt.value.instructionsChanged
      ? { text: t.value.changed, tone: 'warn' }
      : { text: t.value.unchanged, tone: 'neutral' },
);
function attachments(block: AdminTaskRecord['context'][number]) {
  const message = block.message;
  if (!message || !('attachments' in message) || !message.attachments?.length)
    return [];
  return message.attachments.map((attachment) =>
    [
      [t.value.attachment.kind, attachment.kind],
      [t.value.attachment.name, attachment.name],
      [t.value.attachment.mime, attachment.mime],
      [
        t.value.attachment.size,
        attachment.size == null
          ? undefined
          : t.value.bytes(number(attachment.size)),
      ],
      [t.value.attachment.sticker, attachment.stickerId],
      [t.value.attachment.set, attachment.set],
      [t.value.attachment.keywords, attachment.keywords?.join('、')],
      [t.value.attachment.description, attachment.description],
    ].filter((row): row is [string, string] => !!row[1]),
  );
}
const messageJson = ref(new Set<number>());

// CLI additions
const cliOpen = ref(new Set<string>());
function locationLabel(location: CliAdditionLocation) {
  return location.kind === 'system-prompt'
    ? t.value.cli.systemPrompt
    : t.value.cli.message(location.index, location.role);
}

// Execution log
const showReasoning = ref(true);
const events = computed(() =>
  data.value
    ? logEvents(data.value.events).filter(
        (event) => showReasoning.value || event.kind !== 'reasoning',
      )
    : [],
);
const reasoningCount = computed(
  () =>
    data.value?.events.filter(({ kind }) => kind === 'reasoning').length ?? 0,
);
const toolNumbers = computed(
  () =>
    new Map(
      (task.value?.tools ?? []).map((tool, index) => [tool.seq, index + 1]),
    ),
);
const toolOpen = ref(new Set<number>());
const fetched = ref(new Map<number, AdminToolCall | ApiError>());
watch(
  data,
  (value) => {
    if (!value || toolOpen.value.size || phone.value) return;
    const failed = value.task.tools.filter(({ status }) => status === 'error');
    toolOpen.value = new Set(failed.map(({ seq }) => seq));
  },
  { immediate: true },
);
function toggleTool(tool: AdminToolCall) {
  toggle(toolOpen, tool.seq);
  if (
    toolOpen.value.has(tool.seq) &&
    tool.seq >= 0 &&
    !pruned.value &&
    tool.args === null &&
    tool.result === null &&
    !fetched.value.has(tool.seq)
  )
    void loadTool(tool.seq);
}
/** Loads a call's recorded details when the task record left them out. */
async function loadTool(seq: number) {
  const path =
    '/api/tool-call?' +
    new URLSearchParams({ task: id.value, seq: String(seq) });
  let result: AdminToolCall | ApiError;
  try {
    result = await getJson<AdminToolCall>(path);
  } catch (error) {
    result =
      error instanceof ApiError ? error : new ApiError(path, 0, 'internal');
  }
  fetched.value = new Map(fetched.value).set(seq, result);
}
function toolDetail(tool: AdminToolCall) {
  const loaded = fetched.value.get(tool.seq);
  return loaded && !(loaded instanceof ApiError) ? loaded : tool;
}
function toolError(seq: number) {
  const loaded = fetched.value.get(seq);
  return loaded instanceof ApiError ? loaded : undefined;
}
const firstLine = (text: string) => text.split('\n', 1)[0]!;
/** The first line of a result that says something, skipping JSON brackets. */
const summaryLine = (text: string) =>
  text
    .split('\n')
    .find((line) => /\p{L}/u.test(line))
    ?.trim() ?? firstLine(text);
function eventTool(event: TaskEvent) {
  return event.kind === 'tool'
    ? (event.tool ??
        task.value?.tools.find(({ seq }) => seq === event.data.toolSeq))
    : undefined;
}
const finalText = computed(() => {
  const last = data.value?.events.findLast(({ kind }) => kind === 'text');
  return last?.kind === 'text' && last.data.text === data.value?.output
    ? last.seq
    : undefined;
});
// The not-found details start open, like every load error's details.
// Skeleton bar widths, so the loading rows do not line up.
const skWidths = ['62%', '48%', '71%', '55%', '40%', '66%'];
const detailOpen = ref(new Set<string>(['missing']));

// Output
const raw = ref(false);
const outputCopied = ref(false);
async function copyOutput() {
  await navigator.clipboard.writeText(data.value?.output ?? '');
  outputCopied.value = true;
}
const outputMeta = computed(() => {
  if (pruned.value) return t.value.pruned;
  const output = data.value?.output;
  if (!output) return t.value.notSent;
  const reply = sent.value.filter(({ kind }) => kind === 'reply');
  return [
    t.value.messages(Math.max(1, reply.length)),
    t.value.chars(number(output.length)),
    ...reply.map(({ id }) => t.value.message(id)),
  ].join(' · ');
});

// Trace
const traceRows = computed(() => {
  const trace = tracing.data.value;
  if (!trace) return [];
  const begin = Math.min(
    task.value?.createdAt ?? trace.task.createdAt,
    ...trace.spans.map(({ startedAt }) => startedAt),
  );
  const end = Math.max(
    begin + 1,
    ...trace.spans.map(({ startedAt, durationMs }) => startedAt + durationMs),
  );
  return spanTree(trace.spans).map(({ span, depth }) => ({
    span,
    depth,
    name:
      typeof span.attrs.name === 'string'
        ? `${span.name} · ${span.attrs.name}`
        : span.name,
    bad: span.status === 'error',
    tone:
      span.status === 'error'
        ? 'sp-bad'
        : span.name.startsWith('agent.usage') || span.name === 'agent.run'
          ? 'sp-model'
          : span.name.startsWith('outbound')
            ? 'sp-out'
            : span.name.includes('tool')
              ? 'sp-tool'
              : 'sp-other',
    ...place(
      span.startedAt,
      span.startedAt + span.durationMs,
      begin,
      end - begin,
    ),
  }));
});
const traceWall = computed(() => {
  const spans = tracing.data.value?.spans ?? [];
  if (!spans.length) return 1;
  const begin = Math.min(
    task.value?.createdAt ?? Infinity,
    ...spans.map(({ startedAt }) => startedAt),
  );
  return Math.max(
    1,
    ...spans.map(({ startedAt, durationMs }) => startedAt + durationMs - begin),
  );
});
const spanOpen = ref(new Set<number>());

// Sidebar
const summaryOpen = ref(true);
const toolsOpen = ref<boolean>();
const toolsShown = computed(() => toolsOpen.value ?? !phone.value);
const session = computed(() => data.value?.refs?.session);
const thinking = (value: string | undefined) =>
  value ? (m.value.ops.thinking[value] ?? value) : '—';
const fast = computed(() => {
  const tier = data.value?.agent?.serviceTier;
  return tier === 'fast' || tier === 'priority' ? t.value.on : t.value.off;
});
const outcomeNote = computed(() => {
  const value = outcome.value;
  if (!value) return task.value?.error;
  if (value.kind === 'silent')
    return value.silentReason && value.silentReason !== 'NO_REPLY'
      ? t.value.silentWith(value.silentReason)
      : m.value.ops.silentReason;
  if (value.error) return `${value.error.stage} · ${value.error.message}`;
  if (value.kind === 'delivered')
    return t.value.delivered(sent.value.length, chatTitle.value);
  if (value.mergedInto) return t.value.merged;
  return undefined;
});
const errorDetail = computed(() => outcome.value?.error?.detail);
const crumbChat = computed(() =>
  task.value ? { ...task.value, title: chatTitle.value } : undefined,
);
const triggerLabel = computed(() => {
  const trigger = data.value?.trigger;
  return trigger
    ? (m.value.ops.trigger[trigger.reason] ?? trigger.reason)
    : undefined;
});
const tasksInChat = computed(() =>
  task.value
    ? '/tasks?' + new URLSearchParams({ chat: chatKey(task.value) })
    : '/tasks',
);
</script>

<template>
  <nav :aria-label="m.td.crumbs" class="td-crumbs">
    <NuxtLink to="/tasks">{{ m.nav.tasks }}</NuxtLink>
    <span aria-hidden="true">›</span>
    <NuxtLink
      v-if="crumbChat"
      :to="chatPath(crumbChat)"
      class="tr1 td-crumb-chat"
      >{{ crumbChat.title }}</NuxtLink
    >
    <span v-else>—</span>
    <span aria-hidden="true">›</span>
    <span aria-current="page" class="td-here">{{ m.td.detail }}</span>
  </nav>

  <section v-if="notFound" class="pn td-missing" role="alert">
    <ZoomOut :size="40" :stroke-width="1.5" aria-hidden="true" />
    <h1>{{ m.td.notFound }}</h1>
    <div class="muted td-missing-text">{{ m.td.notFoundBody }}</div>
    <div class="line td-gap2 td-id-line">
      <span class="mono tr1" :title="id">{{ id }}</span>
      <CopyIcon :label="m.td.copyId" :text="id" />
    </div>
    <div class="line wrap td-center">
      <NuxtLink to="/tasks" class="bt pri">{{ m.td.backToList }}</NuxtLink>
      <button type="button" class="bt" @click="record.refresh()">
        {{ m.retry }}
      </button>
    </div>
    <div class="td-missing-detail">
      <button
        type="button"
        class="lk plain small"
        :aria-expanded="detailOpen.has('missing')"
        @click="detailOpen = flip(detailOpen, 'missing')"
      >
        <ChevronRight
          :size="12"
          aria-hidden="true"
          :class="{ rot90: detailOpen.has('missing') }"
        />{{ m.ops.details }}
      </button>
      <dl v-if="detailOpen.has('missing')" class="td-dl">
        <dt>{{ m.error.status }}</dt>
        <dd><span class="mono">404</span><code class="cd">notFound</code></dd>
        <dt>{{ m.error.path }}</dt>
        <dd class="brk">
          <span class="mono">GET {{ record.error.value!.path }}</span>
        </dd>
        <dt>{{ m.error.time }}</dt>
        <dd>{{ stamp(record.error.value!.at, zone) }} · {{ place_ }}</dd>
      </dl>
    </div>
  </section>

  <template v-else-if="record.error.value && !data">
    <LoadError :error="record.error.value" @retry="record.refresh()" />
    <div class="emp td-after">{{ m.td.errorAfter }}</div>
  </template>

  <div
    v-else-if="!data"
    class="td-stack"
    aria-busy="true"
    :aria-label="m.loading"
  >
    <div class="pn td-skel-head">
      <div class="line td-gap10">
        <span class="sk td-s280" /><span class="sk td-s56 tag" /><span
          class="sk td-s56 tag"
        />
      </div>
      <span class="sk td-s240" />
      <div class="td-metrics">
        <div v-for="w in skWidths" :key="w" class="td-skel-metric">
          <span class="sk td-p50" /><span
            class="sk td-h18"
            :style="{ width: w }"
          />
        </div>
      </div>
      <div class="line td-gap8">
        <span v-for="w in skWidths" :key="w" class="sk td-skel-jump" />
      </div>
    </div>
    <div class="td-split">
      <div class="td-main">
        <div class="pn">
          <div class="ph"><span class="sk td-s48" /></div>
          <div class="td-skel-bars">
            <span class="sk tag" /><span class="sk td-h28" />
          </div>
        </div>
        <div class="pn">
          <div class="ph"><span class="sk td-s64" /></div>
          <div v-for="w in skWidths.slice(0, 5)" :key="w" class="td-skel-row">
            <span class="sk td-sw" :style="{ width: w }" /><span
              class="grow"
            /><span class="sk td-s64" />
          </div>
        </div>
        <div class="pn">
          <div class="ph"><span class="sk td-s72" /></div>
          <div v-for="w in skWidths.slice(0, 5)" :key="w" class="td-skel-row">
            <span class="sk td-s40" /><span class="sk td-s56 tag" /><span
              class="sk td-sw"
              :style="{ width: w }"
            />
          </div>
        </div>
      </div>
      <div class="pn td-side td-skel-aside">
        <div class="ph"><span class="sk td-s40" /></div>
        <div v-for="w in skWidths" :key="w" class="td-skel-side">
          <span class="sk td-p30" /><span class="sk" :style="{ width: w }" />
        </div>
      </div>
    </div>
  </div>

  <template v-else-if="task">
    <LoadError
      v-if="record.error.value"
      :error="record.error.value"
      @retry="record.refresh()"
    />
    <section class="pn" aria-labelledby="td-h">
      <div class="td-head">
        <div class="line wrap td-gap10">
          <h1 id="td-h" class="td-title">
            <span>{{ m.td.title }}</span><span
              class="tr1 td-id"
              :title="task.id"
              >{{ task.id }}</span
            >
            <CopyIcon :label="m.td.copyId" :text="task.id" />
          </h1>
          <span class="line wrap">
            <span v-if="task.purpose === 'memory'" class="tg tone-primary">{{
              m.tasks.memory
            }}</span>
            <span class="tg" :class="'tone-' + taskTone(task.status)">{{
              statusLabel
            }}</span>
            <span
              v-if="outcome"
              class="tg"
              :class="'tone-' + outcomeTone(outcome.kind)"
              >{{ m.td.outcome[outcome.kind] }}</span
            >
            <span v-if="platform" class="tg tone-outline">{{ platform }}</span>
          </span>
        </div>
        <div class="line wrap td-gap10">
          <span class="hd td-lh20">{{ m.td.ticket }}</span>
          <span v-if="data.tickets.length" class="line wrap td-gap8">
            <NuxtLink
              v-for="ticket in data.tickets"
              :key="ticket.id"
              :to="'/develop/' + ticket.id"
              class="tr1 label"
              ><span class="mono td-ticket">#{{ ticket.id }}</span>
              {{ ticket.title }} →</NuxtLink
            >
          </span>
          <span v-else class="muted">{{ m.td.noTicket }}</span>
          <span class="td-divider" aria-hidden="true" />
          <span class="muted"
            >{{ chatTitle
            }}<template v-if="data.cliAdditions">
              · {{ m.td.turn(data.cliAdditions.turn) }}</template
            ></span
          >
        </div>
        <dl class="td-metrics">
          <div v-for="metric in metrics" :key="metric.label" class="cell-col">
            <dt class="hd">{{ metric.label }}</dt>
            <dd class="tr1 td-metric num">{{ metric.value }}</dd>
            <dd class="tr1 sub">{{ metric.sub }}</dd>
          </div>
        </dl>
        <div class="line wrap td-gap8">
          <span class="hd td-lh20">{{ m.td.sentIds }}</span>
          <span v-for="message in sent" :key="message.id" class="td-sent">
            <span class="mono">{{ message.id }}</span>
            <span class="sub">{{ m.td.sentKind[message.kind] }}</span>
            <CopyIcon
              small
              :label="m.td.copyMessage(message.id)"
              :text="message.id"
            />
          </span>
          <span v-if="!sent.length" class="muted">{{ m.td.noSent }}</span>
        </div>
        <nav :aria-label="m.td.jump" class="td-jumps">
          <a
            v-for="jump in jumps"
            :key="jump.href"
            :href="jump.href"
            class="td-jump"
            >{{ jump.label
            }}<span v-if="jump.n !== undefined" class="muted td-jump-n">{{
              jump.n
            }}</span></a
          >
        </nav>
      </div>
    </section>

    <div v-if="pruned" role="status" class="td-pruned">
      <Archive :size="18" aria-hidden="true" />
      <div class="cell-col td-gap2">
        <b>{{ m.td.prunedTitle }}</b>
        <span>{{ m.td.prunedBody }}</span>
      </div>
    </div>

    <div class="td-split">
      <div class="td-main">
        <section id="t-timing" class="pn" aria-labelledby="h-timing">
          <div class="ph">
            <h2 id="h-timing">{{ m.td.sections.timing }}</h2>
            <span class="muted">{{ seconds(totalMs, locale) }}</span>
            <span class="grow" />
            <span v-if="data.timing?.firstTokenMs !== undefined" class="meta"
              >{{ m.td.ttft }}
              <b class="td-fg">{{
                seconds(data.timing.firstTokenMs, locale)
              }}</b></span
            >
          </div>
          <div class="td-timing">
            <div v-if="phases.length" class="cell-col td-gap6">
              <div
                class="td-phases"
                role="img"
                :aria-label="
                  phases
                    .map((p) => p.label + ' ' + seconds(p.ms, locale))
                    .join('，')
                "
              >
                <span
                  v-for="phase in phases"
                  :key="phase.label"
                  :class="phase.tone"
                  :style="{ width: `calc(${phase.width}% - 2px)` }"
                />
              </div>
              <div class="line wrap td-legend">
                <span
                  v-for="phase in phases"
                  :key="phase.label"
                  class="line td-gap6"
                >
                  <span class="dot square" :class="phase.tone" />{{
                    phase.label
                  }}
                  <b>{{ seconds(phase.ms, locale) }}</b>
                  <span class="muted">{{ phase.percent }}%</span>
                </span>
              </div>
            </div>
            <div class="scroll-x">
              <div class="td-lanes">
                <span class="hd">{{ m.td.lanes.model }}</span>
                <div class="td-lane">
                  <span
                    v-for="(bar, index) in modelLane"
                    :key="index"
                    class="td-bar model"
                    :title="bar.title"
                    :style="{ left: bar.left + '%', width: bar.width + '%' }"
                  />
                  <span
                    v-if="ttftLeft !== undefined"
                    class="td-ttft"
                    aria-hidden="true"
                    :style="{ left: ttftLeft + '%' }"
                  />
                </div>
                <span class="hd">{{ m.td.lanes.tools }}</span>
                <div class="td-lane">
                  <span
                    v-for="(bar, index) in toolLane"
                    :key="index"
                    class="td-bar"
                    :class="bar.bad ? 'bad' : 'tool'"
                    :title="bar.title"
                    :style="{ left: bar.left + '%', width: bar.width + '%' }"
                  />
                </div>
                <span />
                <div class="td-ticks">
                  <span
                    v-for="(tick, index) in timeTicks"
                    :key="tick.label"
                    :class="{ first: index === 0 }"
                    :style="{ left: tick.left + '%' }"
                    >{{ tick.label }}</span
                  >
                </div>
              </div>
            </div>
            <div class="line wrap td-legend muted">
              <span class="line td-gap6"
                ><span class="dot square model" />{{ m.td.lanes.model }}
                <b class="td-fg">{{
                  modelMs === undefined ? '—' : seconds(modelMs, locale)
                }}</b></span
              >
              <span class="line td-gap6"
                ><span class="dot square tool" />{{ m.td.lanes.tools }}
                <b class="td-fg">{{
                  toolMs === undefined ? '—' : seconds(toolMs, locale)
                }}</b></span
              >
              <span v-if="failedTools" class="line td-gap6"
                ><span class="dot square bad" />{{ m.td.lanes.failed }}</span
              >
              <span v-if="ttftLeft !== undefined" class="line td-gap6"
                ><span class="td-ttft-key" aria-hidden="true" />{{
                  m.td.lanes.ttft
                }}</span
              >
            </div>
          </div>
        </section>

        <section id="t-ctx" class="pn" aria-labelledby="h-ctx">
          <div class="ph">
            <h2 id="h-ctx">{{ m.td.sections.context }}</h2>
            <span class="muted">{{
              m.td.contextSummary(data.context.length, number(contextChars))
            }}</span>
            <span class="grow" />
            <span
              v-if="instructionsTag"
              class="tg"
              :class="'tone-' + instructionsTag.tone"
              >{{ m.td.instructions }} {{ instructionsTag.text }}</span
            >
          </div>
          <div v-if="!data.context.length" class="emp">
            {{ m.td.noContext }}
          </div>
          <div v-for="(block, index) in data.context" :key="index" class="rw">
            <button
              type="button"
              class="td-row-button"
              :aria-expanded="contextOpen.has(index)"
              @click="contextOpen = flip(contextOpen, index)"
            >
              <ChevronRight
                :size="12"
                aria-hidden="true"
                class="muted"
                :class="{ rot90: contextOpen.has(index) }"
              />
              <span class="label td-noshrink">{{ block.title }}</span>
              <span class="tr1 sub"
                >{{ m.td.contextKind[block.kind] }} · {{ block.ref
                }}<template v-if="block.text !== undefined">
                  · {{ m.td.chars(number(block.text.length)) }}</template
                ></span
              >
              <span class="grow" />
              <span
                v-if="block.text === undefined && pruned"
                class="tg tone-neutral"
                >{{ m.td.pruned }}</span
              >
            </button>
            <div v-if="contextOpen.has(index)" class="td-row-body">
              <div v-if="block.text !== undefined" class="td-text">
                {{ block.text }}
              </div>
              <div v-else class="prn">
                {{ pruned ? m.td.prunedShort : m.td.noText }}
              </div>
              <dl
                v-for="(rows, n) in attachments(block)"
                :key="n"
                class="td-kv"
              >
                <template v-for="[key, value] in rows" :key="key">
                  <dt>{{ key }}</dt>
                  <dd class="tr1" :title="value">{{ value }}</dd>
                </template>
              </dl>
              <template v-if="block.message">
                <button
                  type="button"
                  class="lk small"
                  :aria-expanded="messageJson.has(index)"
                  @click="messageJson = flip(messageJson, index)"
                >
                  {{ m.td.messageJson }}
                </button>
                <pre v-if="messageJson.has(index)" class="pre">{{
                  JSON.stringify(block.message, null, 2)
                }}</pre>
              </template>
            </div>
          </div>
        </section>

        <section
          v-if="data.cliAdditions || pruned"
          id="t-cli"
          class="pn"
          aria-labelledby="h-cli"
        >
          <div class="ph">
            <h2 id="h-cli">{{ m.td.sections.cli }}</h2>
            <span class="muted">{{
              pruned ? m.td.pruned : data.cliAdditions?.segments.length
            }}</span>
            <span class="grow" />
            <span class="meta">{{
              m.td.cli.note(data.agent?.kind ?? task.agentId ?? '—')
            }}</span>
          </div>
          <div v-if="data.cliAdditions?.error" class="td-pad">
            <div class="text-bad">
              {{ m.td.cli.error }} · {{ firstLine(data.cliAdditions.error) }}
            </div>
            <pre class="pre wrap">{{ data.cliAdditions.error }}</pre>
          </div>
          <div
            v-for="segment in data.cliAdditions?.segments"
            :key="segment.sha256"
            class="rw"
          >
            <button
              type="button"
              class="td-row-button wrap"
              :aria-expanded="cliOpen.has(segment.sha256)"
              @click="cliOpen = flip(cliOpen, segment.sha256)"
            >
              <span class="label">{{ locationLabel(segment.location) }}</span>
              <span v-if="segment.text !== undefined" class="sub">{{
                m.td.chars(number(segment.text.length))
              }}</span>
              <span class="mono muted td-sha"
                >sha256 {{ segment.sha256.slice(0, 6) }}…{{
                  segment.sha256.slice(-4)
                }}</span
              >
              <span class="grow" />
              <span
                class="tg"
                :class="segment.from ? 'tone-neutral' : 'tone-primary'"
                >{{
                  segment.from
                    ? m.td.cli.carried(segment.from.turn)
                    : m.td.cli.fresh
                }}</span
              >
            </button>
            <div v-if="cliOpen.has(segment.sha256)" class="td-row-body">
              <NuxtLink
                v-if="segment.from"
                :to="'/task/' + encodeURIComponent(segment.from.taskId)"
                class="small-link"
                >{{ m.td.cli.openTurn(segment.from.turn) }}</NuxtLink
              >
              <pre v-if="segment.text !== undefined" class="pre wrap">{{
                segment.text
              }}</pre>
              <div v-else class="prn">{{ m.td.noText }}</div>
            </div>
          </div>
          <div v-if="pruned" class="td-pad">
            <div class="prn">{{ m.td.prunedShort }}</div>
          </div>
        </section>

        <section id="t-log" class="pn" aria-labelledby="h-log">
          <div class="ph">
            <h2 id="h-log">{{ m.td.sections.log }}</h2>
            <span class="muted">{{
              pruned
                ? m.td.logPruned(task.tools.length)
                : m.td.logSummary(
                    logEvents(data.events).length,
                    task.tools.length,
                  )
            }}</span>
            <span class="grow" />
            <button
              v-if="!pruned && reasoningCount"
              type="button"
              class="bt td-h26"
              :aria-pressed="showReasoning"
              @click="showReasoning = !showReasoning"
            >
              {{ showReasoning ? m.td.hideReasoning : m.td.showReasoning }}
            </button>
          </div>
          <div v-if="pruned" class="td-pad">
            <div class="prn">{{ m.td.prunedTools }}</div>
          </div>
          <ol class="td-log">
            <template v-if="pruned">
              <li
                v-for="tool in task.tools"
                :id="'tool-' + toolNumbers.get(tool.seq)"
                :key="tool.seq"
                class="rw td-event"
              >
                <span class="mono muted td-at">{{
                  offset(tool.startedAt - start)
                }}</span>
                <div class="cell-col td-gap6">
                  <div class="line wrap td-gap8">
                    <span class="tg tone-run">{{
                      m.td.toolN(toolNumbers.get(tool.seq) ?? 0)
                    }}</span>
                    <span class="mono label td-tool-name">{{ tool.name }}</span>
                    <span class="grow" />
                    <span class="tg" :class="'tone-' + toolTone(tool)">{{
                      m.td.toolStatus(tool.status, tool.endedAt)
                    }}</span>
                    <span class="sub num">{{
                      tool.endedAt === null
                        ? '…'
                        : seconds(tool.endedAt - tool.startedAt, locale)
                    }}</span>
                    <button
                      type="button"
                      class="lk small"
                      :aria-expanded="toolOpen.has(tool.seq)"
                      @click="toggleTool(tool)"
                    >
                      {{ toolOpen.has(tool.seq) ? m.ops.collapse : m.ops.expand
                      }}<ChevronDown
                        :size="12"
                        aria-hidden="true"
                        :class="{ rot180: toolOpen.has(tool.seq) }"
                      />
                    </button>
                  </div>
                  <div v-if="toolOpen.has(tool.seq)" class="cell-col td-gap8">
                    <div class="cell-col td-gap4">
                      <span class="hd">{{ m.td.args }}</span>
                      <div class="prn">{{ m.td.prunedShort }}</div>
                    </div>
                    <div class="cell-col td-gap4">
                      <span class="hd">{{ m.td.result }}</span>
                      <div class="prn">{{ m.td.prunedShort }}</div>
                    </div>
                  </div>
                </div>
              </li>
            </template>
            <template v-else>
              <li
                v-for="event in events"
                :id="
                  event.kind === 'tool'
                    ? 'tool-' + toolNumbers.get(event.data.toolSeq)
                    : undefined
                "
                :key="event.seq"
                class="rw td-event"
              >
                <span class="mono muted td-at">{{
                  offset(event.at - start)
                }}</span>
                <div class="cell-col td-gap6">
                  <template v-if="event.kind === 'tool'">
                    <template v-for="tool in [eventTool(event)]" :key="'t'">
                      <div v-if="tool" class="line wrap td-gap8">
                        <span class="tg tone-run">{{
                          m.td.toolN(toolNumbers.get(tool.seq) ?? 0)
                        }}</span>
                        <span class="mono label td-tool-name">{{
                          tool.name
                        }}</span>
                        <span
                          v-if="tool.argsPreview"
                          class="mono tr1 muted td-target"
                          :title="tool.argsPreview"
                          >{{ tool.argsPreview }}</span
                        >
                        <span class="grow" />
                        <span class="tg" :class="'tone-' + toolTone(tool)">{{
                          m.td.toolStatus(tool.status, tool.endedAt)
                        }}</span>
                        <span class="sub num">{{
                          tool.endedAt === null
                            ? '…'
                            : seconds(tool.endedAt - tool.startedAt, locale)
                        }}</span>
                        <button
                          type="button"
                          class="lk small"
                          :aria-expanded="toolOpen.has(tool.seq)"
                          @click="toggleTool(tool)"
                        >
                          {{
                            toolOpen.has(tool.seq)
                              ? m.ops.collapse
                              : m.ops.expand
                          }}<ChevronDown
                            :size="12"
                            aria-hidden="true"
                            :class="{ rot180: toolOpen.has(tool.seq) }"
                          />
                        </button>
                      </div>
                      <div
                        v-if="tool && tool.status === 'error' && tool.result"
                        class="text-bad td-tool-error"
                      >
                        {{ summaryLine(tool.result) }}
                      </div>
                      <div
                        v-if="tool && toolOpen.has(tool.seq)"
                        class="cell-col td-gap8"
                      >
                        <LoadError
                          v-if="toolError(tool.seq)"
                          :error="toolError(tool.seq)!"
                          @retry="loadTool(tool.seq)"
                        />
                        <div class="cell-col td-gap4">
                          <span class="hd">{{ m.td.args }}</span>
                          <pre
                            v-if="toolDetail(tool).args !== null"
                            class="pre"
                            >{{ toolDetail(tool).args }}</pre>
                          <div v-else class="prn">{{ m.td.notRecorded }}</div>
                        </div>
                        <div
                          v-if="toolDetail(tool).diff"
                          class="cell-col td-gap4"
                        >
                          <span class="hd">{{ m.td.diff }}</span>
                          <div class="td-diff">
                            <div
                              v-for="(line, n) in diffLines(
                                toolDetail(tool).diff!,
                              )"
                              :key="n"
                              :class="'df-' + line.kind"
                            >
                              {{ line.text || ' ' }}
                            </div>
                          </div>
                        </div>
                        <div class="cell-col td-gap4">
                          <span class="hd">{{ m.td.result }}</span>
                          <pre
                            v-if="toolDetail(tool).result !== null"
                            class="pre"
                            :class="{ 'td-bad-pre': tool.status === 'error' }"
                            >{{ toolDetail(tool).result }}</pre>
                          <div v-else class="prn">{{ m.td.notRecorded }}</div>
                        </div>
                        <span v-if="toolDetail(tool).callId" class="sub"
                          >{{ m.td.callId }}
                          <code class="cd">{{
                            toolDetail(tool).callId
                          }}</code></span
                        >
                      </div>
                    </template>
                  </template>
                  <template v-else-if="event.kind === 'reasoning'">
                    <div class="line wrap td-gap8">
                      <span class="tg tone-neutral">{{ m.td.reasoning }}</span>
                      <span class="sub">{{
                        m.td.chars(number(event.data.text.length))
                      }}</span>
                    </div>
                    <div class="muted td-reason">{{ event.data.text }}</div>
                  </template>
                  <template v-else-if="event.kind === 'text'">
                    <div class="line wrap td-gap8">
                      <span class="tg tone-neutral">{{ m.td.modelText }}</span>
                      <a
                        v-if="event.seq === finalText"
                        href="#t-out"
                        class="small-link"
                        >{{ m.td.seeOutput }}</a
                      >
                    </div>
                    <div v-if="event.seq !== finalText" class="td-text">
                      {{ event.data.text }}
                    </div>
                  </template>
                  <div v-else class="line wrap td-note">
                    <template v-if="event.kind === 'supplement'">
                      <span class="tg tone-primary">{{
                        m.td.notes.supplement
                      }}</span>
                      <span>{{
                        m.td.notes.supplementText(event.data.messageId)
                      }}</span>
                    </template>
                    <template v-else-if="event.kind === 'compaction'">
                      <span class="tg tone-neutral">{{
                        m.td.notes.compaction
                      }}</span>
                      <span>{{
                        event.data.tokensBefore !== undefined
                          ? m.td.notes.compacted(
                              number(event.data.tokensBefore),
                              event.data.tokensAfter === undefined
                                ? '—'
                                : number(event.data.tokensAfter),
                            )
                          : (event.data.status ?? '')
                      }}</span>
                      <code class="cd">{{ event.data.trigger }}</code>
                    </template>
                    <template v-else-if="event.kind === 'progress'">
                      <span class="tg tone-run">{{ m.td.notes.progress }}</span>
                      <span>{{ event.data.text }}</span>
                      <code class="cd">{{
                        m.td.message(event.data.messageId)
                      }}</code>
                    </template>
                    <template v-else-if="event.kind === 'delivery'">
                      <span class="tg tone-ok">{{
                        event.data.intermediate
                          ? m.td.notes.intermediate
                          : m.td.notes.delivered
                      }}</span>
                      <span class="tr1 td-grow">{{ event.data.text }}</span>
                      <code class="cd">{{
                        m.td.message(event.data.messageId)
                      }}</code>
                      <span v-if="event.data.metered" class="tg tone-warn">{{
                        m.td.notes.metered
                      }}</span>
                    </template>
                    <template v-else-if="event.kind === 'retry'">
                      <span class="tg tone-warn">{{
                        m.td.notes.retry(event.data.attempt)
                      }}</span>
                      <span>{{ event.data.message }}</span>
                      <code class="cd">{{ event.data.code }}</code>
                      <span v-if="event.data.delayMs !== null" class="sub">{{
                        m.td.notes.retryIn(seconds(event.data.delayMs, locale))
                      }}</span>
                      <pre v-if="event.data.detail" class="pre wrap td-full">{{
                        event.data.detail
                      }}</pre>
                    </template>
                    <template v-else-if="event.kind === 'rerun'">
                      <span class="tg tone-warn">{{
                        m.td.notes.rerun(event.data.attempt)
                      }}</span>
                      <span>{{
                        m.td.notes.rerunReason[event.data.reason]
                      }}</span>
                      <pre class="pre wrap td-full">{{
                        event.data.summary
                      }}</pre>
                      <pre
                        v-if="event.data.summaryError"
                        class="pre wrap td-full td-bad-pre"
                        >{{ event.data.summaryError }}</pre>
                    </template>
                    <template v-else-if="event.kind === 'error'">
                      <span class="tg tone-bad">{{ m.td.notes.error }}</span>
                      <span class="text-bad"
                        >{{ event.data.stage }} · {{ event.data.message }}</span
                      >
                      <code class="cd">{{ event.data.code }}</code>
                      <pre
                        v-if="event.data.detail"
                        class="pre wrap td-full td-bad-pre"
                        >{{ event.data.detail }}</pre>
                    </template>
                    <template v-else-if="event.kind === 'web-media'">
                      <span class="tg tone-neutral">{{
                        m.td.notes.media
                      }}</span>
                      <span class="mono tr1 td-grow">{{ event.data.url }}</span>
                      <span class="sub">{{
                        seconds(event.data.durationMs, locale)
                      }}</span>
                      <code v-if="event.data.incompleteReason" class="cd">{{
                        event.data.incompleteReason
                      }}</code>
                    </template>
                  </div>
                </div>
              </li>
              <li v-if="outcome?.delivery" class="rw td-event">
                <span class="mono muted td-at">{{
                  task.finishedAt === null
                    ? ''
                    : offset(task.finishedAt - start)
                }}</span>
                <div class="line wrap td-note">
                  <span class="tg tone-ok">{{ m.td.notes.sent }}</span>
                  <span>{{ m.td.notes.sentTo(chatTitle) }}</span>
                  <template
                    v-for="(part, n) in outcome.delivery.parts"
                    :key="n"
                  >
                    <code v-if="part.messageId" class="cd">{{
                      m.td.message(part.messageId)
                    }}</code>
                    <span v-else-if="part.error" class="text-bad">{{
                      firstLine(part.error)
                    }}</span>
                  </template>
                </div>
              </li>
            </template>
          </ol>
          <div
            v-if="!pruned && !showReasoning && reasoningCount"
            class="td-hidden"
          >
            {{ m.td.hiddenReasoning(reasoningCount) }}
          </div>
          <div
            v-if="
              !pruned && !logEvents(data.events).length && !outcome?.delivery
            "
            class="emp"
          >
            {{ m.td.noEvents }}
          </div>
        </section>

        <section id="t-net" class="pn" aria-labelledby="h-net">
          <div class="ph">
            <h2 id="h-net">{{ m.td.sections.net }}</h2>
            <span class="muted">{{
              pruned ? m.td.pruned : m.td.rows(egress.length + egressOmitted)
            }}</span>
            <span
              v-if="egress.some((e) => e.data.flag === 'red')"
              class="tg tone-bad"
              >{{
                m.td.net.blockedN(
                  egress.filter((e) => e.data.flag === 'red').length,
                )
              }}</span
            >
            <span
              v-if="egress.some((e) => e.data.flag === 'yellow')"
              class="tg tone-warn"
              >{{
                m.td.net.externalN(
                  egress.filter((e) => e.data.flag === 'yellow').length,
                )
              }}</span
            >
          </div>
          <div v-if="pruned" class="td-pad">
            <div class="prn">{{ m.td.prunedShort }}</div>
          </div>
          <div v-else-if="!egress.length" class="emp td-pad24">
            {{ m.td.net.none }}
          </div>
          <template v-else>
            <div class="scroll-x">
              <div role="table" :aria-label="m.td.sections.net" class="td-net">
                <div role="row" class="gt-head hd">
                  <span role="columnheader">{{ m.td.net.time }}</span>
                  <span role="columnheader">{{ m.td.net.method }}</span>
                  <span role="columnheader">{{ m.td.net.destination }}</span>
                  <span role="columnheader">{{ m.td.net.status }}</span>
                  <span role="columnheader" class="right">{{
                    m.td.net.bytes
                  }}</span>
                  <span role="columnheader">{{ m.td.net.origin }}</span>
                  <span role="columnheader">{{ m.td.net.route }}</span>
                  <span role="columnheader">{{ m.td.net.flag }}</span>
                </div>
                <div
                  v-for="row in egress"
                  :key="row.seq"
                  role="row"
                  class="gt-row rw td-net-row"
                  :class="{ blocked: row.data.flag === 'red' }"
                >
                  <span role="cell" class="mono muted">{{
                    clockSeconds(row.at, zone)
                  }}</span>
                  <span role="cell" class="mono">{{ row.data.method }}</span>
                  <span role="cell" class="line td-gap2">
                    <span
                      class="mono tr1 td-dest"
                      :title="row.data.destination"
                      >{{ row.data.destination }}</span
                    >
                    <CopyIcon
                      small
                      :label="m.td.net.copy"
                      :text="row.data.destination"
                    />
                  </span>
                  <span role="cell" class="mono td-dest">{{
                    row.data.status ?? '—'
                  }}</span>
                  <span role="cell" class="right num">{{
                    row.data.responseBytes === null
                      ? '—'
                      : bytes(row.data.responseBytes)
                  }}</span>
                  <span
                    role="cell"
                    class="mono tr1 muted"
                    :title="row.data.origin ?? ''"
                    >{{ row.data.origin ?? '—' }}</span
                  >
                  <span role="cell" class="tr1 sub">{{
                    row.data.route ?? '—'
                  }}</span>
                  <span role="cell">
                    <span v-if="row.data.flag === 'red'" class="tg tone-bad">{{
                      m.td.net.blocked
                    }}</span>
                    <span
                      v-else-if="row.data.flag === 'yellow'"
                      class="tg tone-warn"
                      >{{ m.td.net.external }}</span
                    >
                    <span v-else class="muted">—</span>
                  </span>
                </div>
              </div>
            </div>
            <div class="line wrap td-net-legend sub">
              <span>{{ m.td.net.blockedHelp }}</span>
              <span>{{ m.td.net.externalHelp }}</span>
              <span v-if="egressOmitted">{{
                m.td.net.omitted(number(egressOmitted))
              }}</span>
            </div>
          </template>
        </section>

        <section id="t-out" class="pn" aria-labelledby="h-out">
          <div class="ph">
            <h2 id="h-out">{{ m.td.sections.output }}</h2>
            <span class="muted">{{ outputMeta }}</span>
            <span class="grow" />
            <template v-if="data.output && !pruned">
              <div class="segs" role="group" :aria-label="m.td.view">
                <button type="button" :aria-pressed="!raw" @click="raw = false">
                  {{ m.td.rendered }}
                </button>
                <button type="button" :aria-pressed="raw" @click="raw = true">
                  {{ m.td.raw }}
                </button>
              </div>
              <button type="button" class="bt td-h26" @click="copyOutput">
                <Copy :size="12" aria-hidden="true" />{{
                  outputCopied ? m.copied : m.td.copy
                }}
              </button>
            </template>
          </div>
          <div v-if="pruned" class="td-pad cell-col td-gap8">
            <div class="prn">{{ m.td.prunedShort }}</div>
            <div class="line wrap td-gap8 sub">
              <span>{{ m.td.sentIds }}</span>
              <span v-for="message in sent" :key="message.id"
                ><span class="mono td-fg">{{ message.id }}</span>
                {{ m.td.sentKind[message.kind] }}</span
              >
              <span v-if="!sent.length">{{ m.td.noSent }}</span>
            </div>
          </div>
          <template v-else-if="data.output">
            <div v-if="!raw" class="td-output">
              <MarkdownText :text="data.output" />
            </div>
            <div v-else class="td-pad">
              <pre class="pre wrap">{{ data.output }}</pre>
            </div>
          </template>
          <div
            v-else-if="outcome?.kind === 'silent' || task.silent"
            class="emp td-pad24"
          >
            <span class="tg tone-wait">{{ m.ops.noReply }}</span>
            <div class="td-fg">{{ outcomeNote }}</div>
            <div>{{ m.td.silentBody }}</div>
          </div>
          <div v-else class="emp td-pad24">
            {{ running ? m.td.outputPending : m.td.noOutput }}
          </div>
        </section>

        <section id="t-trace" class="pn" aria-labelledby="h-trace">
          <div class="ph">
            <h2 id="h-trace">{{ m.td.sections.trace }}</h2>
            <span class="muted">{{
              tracing.error.value
                ? m.td.traceNotLoaded
                : tracing.data.value
                  ? m.td.spans(
                      tracing.data.value.spans.length,
                      seconds(traceWall, locale),
                    )
                  : m.loading
            }}</span>
          </div>
          <div v-if="tracing.error.value" class="td-pad">
            <LoadError
              :error="tracing.error.value"
              :message="m.td.traceError"
              @retry="tracing.refresh()"
            />
          </div>
          <LoadingRows v-else-if="!tracing.data.value" :rows="4" />
          <div v-else-if="!traceRows.length" class="emp">
            {{ m.td.noSpans }}
          </div>
          <div v-else class="scroll-x">
            <div role="table" :aria-label="m.td.waterfall" class="td-trace">
              <div role="row" class="td-trace-row hd td-trace-head">
                <span role="columnheader">span</span>
                <span role="columnheader" class="td-trace-ticks">
                  <span
                    v-for="(tick, index) in ticks(traceWall)"
                    :key="tick.label"
                    :class="{ first: index === 0 }"
                    :style="{ left: tick.left + '%' }"
                    >{{ tick.label }}</span
                  >
                </span>
                <span role="columnheader" class="right">{{
                  m.td.duration
                }}</span>
              </div>
              <template v-for="(row, index) in traceRows" :key="index">
                <div role="row" class="td-trace-row">
                  <button
                    role="cell"
                    type="button"
                    class="mono tr1 td-span-name"
                    :class="{
                      'text-bad': row.bad,
                      [`d${Math.min(6, row.depth)}`]: true,
                    }"
                    :title="row.name"
                    :aria-expanded="spanOpen.has(index)"
                    @click="spanOpen = flip(spanOpen, index)"
                  >
                    {{ row.name }}
                  </button>
                  <span role="cell" class="td-track">
                    <span
                      class="td-span-bar"
                      :class="row.tone"
                      :style="{ left: row.left + '%', width: row.width + '%' }"
                    />
                  </span>
                  <span role="cell" class="right num sub">{{
                    seconds(row.span.durationMs, locale)
                  }}</span>
                </div>
                <div v-if="spanOpen.has(index)" class="td-span-detail">
                  <span class="sub"
                    >{{ stamp(row.span.startedAt, zone) }} ·
                    {{ row.span.status }}</span
                  >
                  <pre v-if="Object.keys(row.span.attrs).length" class="pre">{{
                    JSON.stringify(row.span.attrs, null, 2)
                  }}</pre>
                  <span v-else class="sub">{{ m.td.noAttributes }}</span>
                </div>
              </template>
            </div>
          </div>
        </section>
      </div>

      <aside class="td-side" :aria-label="m.td.aside">
        <section class="pn" aria-labelledby="h-sum">
          <div class="ph">
            <h2 id="h-sum">{{ m.td.summary }}</h2>
            <span class="grow" />
            <button
              v-if="phone"
              type="button"
              class="bt td-h32"
              :aria-expanded="summaryOpen"
              @click="summaryOpen = !summaryOpen"
            >
              {{ summaryOpen ? m.ops.collapse : m.ops.expand }}
            </button>
          </div>
          <div v-if="!summaryOpen" class="line wrap td-pad10">
            <span
              v-if="data.trigger"
              class="tg"
              :class="data.trigger.triggered ? 'tone-ok' : 'tone-neutral'"
              >{{
                data.trigger.triggered ? m.td.triggered : m.td.skipped
              }}</span
            >
            <span
              v-if="outcome"
              class="tg"
              :class="'tone-' + outcomeTone(outcome.kind)"
              >{{ m.td.outcome[outcome.kind] }}</span
            >
            <span v-if="session" class="tg tone-neutral">{{
              m.td.sessionTag(m.td.sessionMode[session.mode])
            }}</span>
            <span
              v-if="instructionsTag"
              class="tg"
              :class="'tone-' + instructionsTag.tone"
              >{{ m.td.instructions }} {{ instructionsTag.text }}</span
            >
          </div>
          <template v-else>
            <div class="okv td-side-kv td-first">
              <span class="hd">{{ m.td.trigger }}</span>
              <div class="cell-col td-gap2">
                <span v-if="data.trigger" class="line wrap td-base">
                  <span
                    class="tg"
                    :class="data.trigger.triggered ? 'tone-ok' : 'tone-neutral'"
                    >{{
                      data.trigger.triggered ? m.td.triggered : m.td.skipped
                    }}</span>{{ triggerLabel
                  }}<code class="cd">{{ data.trigger.reason }}</code>
                </span>
                <span v-else class="muted">{{
                  task.purpose === 'memory' ? m.tasks.memory : '—'
                }}</span>
                <NuxtLink
                  v-if="task.sourceSeq"
                  :to="chatPath(task) + '#msg-' + task.sourceSeq"
                  class="small-link"
                  >{{ m.td.source(number(task.sourceSeq)) }}</NuxtLink
                >
              </div>
            </div>
            <div class="okv td-side-kv">
              <span class="hd">{{ m.td.agent }}</span>
              <div class="cell-col">
                <span
                  ><b>{{ data.agent?.agentId ?? task.agentId ?? '—' }}</b>
                  <span v-if="data.agent?.kind" class="mono muted td-kind">
                    {{ data.agent.kind }}</span
                  ></span
                >
                <span class="mono tr1">{{
                  data.agent?.model ?? task.model ?? '—'
                }}</span>
                <span class="sub">{{
                  m.td.agentLine(
                    data.agent && data.agent.requestedModel !== data.agent.model
                      ? data.agent.requestedModel
                      : m.td.noPinned,
                    thinking(data.agent?.reasoning),
                    fast,
                  )
                }}</span>
              </div>
            </div>
            <div v-if="session" class="okv td-side-kv">
              <span class="hd">{{ m.td.session }}</span>
              <div class="cell-col td-gap2">
                <span class="line">
                  <span class="tg tone-neutral">{{
                    m.td.sessionMode[session.mode]
                  }}</span>
                  <code class="cd">{{ session.mode }}</code>
                  <span v-if="data.cliAdditions">{{
                    m.td.turn(data.cliAdditions.turn)
                  }}</span>
                </span>
                <span v-if="session.sessionId" class="line td-gap2">
                  <span
                    class="mono tr1 muted td-sid"
                    :title="session.sessionId"
                    >{{ session.sessionId }}</span
                  >
                  <CopyIcon
                    small
                    :label="m.td.copySession"
                    :text="session.sessionId"
                  />
                </span>
                <span v-if="session.reason" class="sub">{{
                  m.td.sessionReason(session.reason)
                }}</span>
                <span v-if="session.resumedAt" class="sub"
                  >{{ m.td.resumedAt }}
                  <code class="cd">{{ session.resumedAt }}</code></span
                >
              </div>
            </div>
            <div class="okv td-side-kv">
              <span class="hd">token</span>
              <div class="cell-col td-gap8">
                <div
                  v-for="(run, index) in runs"
                  :key="index"
                  class="cell-col td-gap2"
                >
                  <span class="label">{{
                    runs.length > 1 ? m.td.runN(index + 1) : m.td.runOne
                  }}</span>
                  <dl class="td-tokens">
                    <dt>{{ m.td.tokens.input }}</dt>
                    <dd class="num">
                      {{
                        run.inputTokens === undefined
                          ? '—'
                          : number(run.inputTokens)
                      }}
                    </dd>
                    <dt>{{ m.td.tokens.output }}</dt>
                    <dd class="num">
                      {{
                        run.outputTokens === undefined
                          ? '—'
                          : number(run.outputTokens)
                      }}
                    </dd>
                    <dt>{{ m.td.tokens.cached }}</dt>
                    <dd class="num">
                      {{
                        run.cachedInputTokens === undefined
                          ? '—'
                          : number(run.cachedInputTokens)
                      }}
                    </dd>
                    <dt>{{ m.td.tokens.written }}</dt>
                    <dd class="num">
                      {{
                        run.cacheWriteTokens === undefined
                          ? '—'
                          : number(run.cacheWriteTokens)
                      }}
                    </dd>
                  </dl>
                </div>
              </div>
            </div>
            <div v-if="lastPrompt" class="okv td-side-kv">
              <span class="hd">{{ m.td.prompt }}</span>
              <div class="cell-col td-gap4">
                <span class="line">
                  <span class="td-w28">{{ m.td.lanes.tools }}</span>
                  <span class="num">{{
                    m.td.chars(number(lastPrompt.toolsChars))
                  }}</span>
                  <span class="grow" />
                  <span
                    v-if="lastPrompt.toolsChanged !== undefined"
                    class="tg"
                    :class="
                      lastPrompt.toolsChanged ? 'tone-warn' : 'tone-neutral'
                    "
                    >{{
                      lastPrompt.toolsChanged ? m.td.changed : m.td.unchanged
                    }}</span
                  >
                </span>
                <span class="line">
                  <span class="td-w28">{{ m.td.instructions }}</span>
                  <span class="num">{{
                    m.td.chars(number(lastPrompt.instructionsChars))
                  }}</span>
                  <span class="grow" />
                  <span
                    v-if="instructionsTag"
                    class="tg"
                    :class="'tone-' + instructionsTag.tone"
                    >{{ instructionsTag.text }}</span
                  >
                </span>
                <span class="sub">{{
                  m.td.promptLine(
                    lastPrompt.toolCount,
                    number(lastPrompt.historyChars),
                    number(lastPrompt.newChars),
                    lastPrompt.imageCount,
                    number(lastPrompt.summaryChars),
                  )
                }}</span>
                <span class="sub mono"
                  >{{ m.td.hashes }} {{ lastPrompt.toolsHash }} ·
                  {{ lastPrompt.instructionsHash }}</span
                >
                <span class="sub">{{
                  lastPrompt.resumed ? m.td.resumedPrompt : m.td.freshPrompt
                }}</span>
              </div>
            </div>
            <div class="okv td-side-kv">
              <span class="hd">{{ m.td.result }}</span>
              <div class="cell-col td-gap2">
                <span class="line wrap td-base">
                  <span
                    class="tg"
                    :class="
                      'tone-' +
                      (outcome
                        ? outcomeTone(outcome.kind)
                        : taskTone(task.status))
                    "
                    >{{
                      outcome ? m.td.outcome[outcome.kind] : statusLabel
                    }}</span
                  >
                  <code class="cd">{{
                    outcome?.error?.code ?? outcome?.kind ?? task.status
                  }}</code>
                </span>
                <span
                  v-if="outcomeNote"
                  :class="
                    outcome?.kind === 'silent'
                      ? 'text-wait'
                      : outcome?.error || task.error
                        ? 'text-bad'
                        : ''
                  "
                  >{{ outcomeNote }}</span
                >
                <span v-if="outcome?.error?.explanation" class="sub">{{
                  outcome.error.explanation
                }}</span>
                <span v-if="outcome?.error?.requestId" class="sub"
                  >{{ m.td.requestId }}
                  <code class="cd">{{ outcome.error.requestId }}</code></span
                >
                <template v-if="errorDetail">
                  <button
                    type="button"
                    class="lk small"
                    :aria-expanded="detailOpen.has('error')"
                    @click="detailOpen = flip(detailOpen, 'error')"
                  >
                    {{
                      detailOpen.has('error') ? m.td.hideError : m.td.showError
                    }}
                  </button>
                  <pre
                    v-if="detailOpen.has('error')"
                    class="pre wrap td-bad-pre"
                    >{{ errorDetail }}</pre>
                </template>
                <template
                  v-for="(part, n) in outcome?.delivery?.parts ?? []"
                  :key="n"
                >
                  <span v-if="part.error" class="text-bad sub">{{
                    part.error
                  }}</span>
                </template>
                <NuxtLink
                  v-if="outcome?.mergedInto"
                  :to="'/task/' + encodeURIComponent(outcome.mergedInto)"
                  class="mono small-link"
                  >{{ outcome.mergedInto.slice(0, 8) }}</NuxtLink
                >
              </div>
            </div>
            <div class="okv td-side-kv">
              <span class="hd">{{ m.td.parallel }}</span>
              <div class="cell-col td-gap2">
                <template
                  v-for="overlap in outcome?.fileOverlaps ?? []"
                  :key="overlap.otherTaskId"
                >
                  <span class="line text-warn label"
                    ><TriangleAlert :size="14" aria-hidden="true" />{{
                      m.td.sameFiles
                    }}</span
                  >
                  <NuxtLink
                    :to="'/task/' + encodeURIComponent(overlap.otherTaskId)"
                    class="mono tr1 small-link"
                    :title="overlap.otherTaskId"
                    >{{ overlap.otherTaskId.slice(0, 8) }}</NuxtLink
                  >
                  <span
                    class="mono tr1 sub"
                    :title="overlap.paths.join('\n')"
                    >{{
                      m.td.files(overlap.paths[0] ?? '', overlap.count)
                    }}</span
                  >
                </template>
                <span v-if="!outcome?.fileOverlaps?.length" class="muted">{{
                  m.td.noParallel
                }}</span>
              </div>
            </div>
            <div v-if="data.refs" class="okv td-side-kv">
              <span class="hd">{{ m.td.versions }}</span>
              <div class="cell-col td-gap2">
                <span class="line wrap"
                  ><span class="sub">tsugimori</span
                  ><code class="mono">{{
                    data.refs.tsugimori.commit.slice(0, 12)
                  }}</code
                  ><span
                    v-if="data.refs.tsugimori.dirty"
                    class="tg tone-warn"
                    >{{ m.td.dirty }}</span
                  ></span
                >
                <span class="line wrap"
                  ><span class="sub">workspace</span
                  ><code class="mono">{{
                    data.refs.workspace?.commit?.slice(0, 12) ?? '—'
                  }}</code
                  ><span class="sub">{{
                    m.td.fileCount(data.refs.workspace?.files.length ?? 0)
                  }}</span></span
                >
              </div>
            </div>
          </template>
        </section>

        <section class="pn" aria-labelledby="h-tools">
          <div class="ph" :class="{ 'td-closed': !toolsShown }">
            <h2 id="h-tools">{{ m.td.lanes.tools }}</h2>
            <span class="muted">{{ task.tools.length }}</span>
            <span class="grow" />
            <button
              v-if="phone"
              type="button"
              class="bt td-h32"
              :aria-expanded="toolsShown"
              @click="toolsOpen = !toolsShown"
            >
              {{ toolsShown ? m.ops.collapse : m.ops.expand }}
            </button>
          </div>
          <template v-if="toolsShown">
            <a
              v-for="(tool, index) in task.tools"
              :key="tool.seq"
              :href="'#tool-' + (index + 1)"
              class="rw td-tool-row"
            >
              <span class="sub">{{ index + 1 }}</span>
              <span class="cell-col">
                <span class="mono tr1 label">{{ tool.name }}</span>
                <span v-if="tool.status === 'denied'" class="td-tool-note">{{
                  m.td.denied
                }}</span>
              </span>
              <span class="tg" :class="'tone-' + toolTone(tool)">{{
                m.td.toolStatus(tool.status, tool.endedAt)
              }}</span>
              <span class="sub num td-tool-dur">{{
                tool.endedAt === null
                  ? '…'
                  : seconds(tool.endedAt - tool.startedAt, locale)
              }}</span>
            </a>
            <div v-if="!task.tools.length" class="emp td-pad20">
              {{ m.td.noToolsBody }}
            </div>
          </template>
        </section>

        <NuxtLink :to="tasksInChat" class="td-more">{{
          m.td.moreInChat
        }}</NuxtLink>
      </aside>
    </div>
  </template>
</template>

<style scoped>
.td-crumbs {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
  min-width: 0;
  color: var(--muted);
}
.td-crumb-chat {
  max-width: 220px;
}
.td-here {
  color: var(--fg);
}
.td-stack,
.td-main,
.td-side {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.td-split {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 16px;
}
.td-main {
  flex: 999 1 720px;
  min-width: 0;
}
.td-side {
  flex: 1 1 340px;
  min-width: 0;
}
.td-head {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px;
}
.td-title {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
  font-size: 18px;
  line-height: 26px;
}
.td-id {
  font-family: var(--mono);
  font-size: 15px;
  font-weight: 500;
}
.td-gap2 {
  gap: 2px;
}
.td-gap4 {
  gap: 4px;
}
.td-gap6 {
  gap: 6px;
}
.td-gap8 {
  gap: 4px 8px;
}
.td-gap10 {
  gap: 4px 10px;
}
.td-lh20 {
  line-height: 20px;
}
.td-ticket {
  font-size: 13px;
}
.td-divider {
  width: 1px;
  height: 14px;
  background: var(--line2);
}
.td-metrics {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 10px 16px;
  margin: 0;
  padding: 12px 0 0;
  border-top: 1px solid var(--line);
}
.td-metrics dd {
  margin: 0;
}
.td-metric {
  font-size: 16px;
  line-height: 24px;
  font-weight: 600;
}
.td-sent {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding-left: 6px;
  border-radius: 4px;
  box-shadow: inset 0 0 0 1px var(--line);
}
.td-jumps {
  display: flex;
  gap: 6px;
  padding-bottom: 2px;
  overflow-x: auto;
}
.td-jump {
  display: inline-flex;
  align-items: center;
  height: 26px;
  padding: 0 10px;
  border-radius: 13px;
  box-shadow: inset 0 0 0 1px var(--line2);
  color: var(--fg);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
}
.td-jump:hover {
  background: var(--hover);
  text-decoration: none;
}
.td-jump-n {
  margin-left: 4px;
}
.td-pruned {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px 14px;
  border: 1px solid var(--line2);
  border-radius: 8px;
  background: var(--neutral-bg);
}
.td-pruned > svg {
  flex: 0 0 18px;
  margin-top: 1px;
  color: var(--neutral);
}
.td-pruned b {
  color: var(--neutral);
}
.td-timing {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 14px;
}
.td-phases {
  display: flex;
  gap: 2px;
  height: 14px;
  overflow: hidden;
  border-radius: 4px;
}
.td-phases span {
  display: block;
  flex: 0 0 auto;
  min-width: 3px;
}
.ph-queue {
  background: var(--line2);
}
.ph-context {
  background: var(--run);
}
.ph-agent {
  background: var(--primary);
}
.ph-delivery {
  background: var(--ok);
}
.dot.model {
  background: var(--primary);
}
.dot.tool {
  background: var(--run);
}
.dot.bad {
  background: var(--bad);
}
.td-legend {
  gap: 4px 16px;
  font-size: 12px;
  line-height: 16px;
}
.td-legend b {
  font-weight: 600;
}
.td-fg {
  color: var(--fg);
}
.td-lanes {
  display: grid;
  grid-template-columns: 52px minmax(0, 1fr);
  align-items: center;
  gap: 6px 10px;
  font-size: 12px;
}
.td-lane {
  position: relative;
  height: 16px;
  border-radius: 3px;
  background: var(--hover);
}
.td-bar {
  position: absolute;
  top: 2px;
  bottom: 2px;
  min-width: 2px;
  border-radius: 2px;
}
.td-bar.model {
  background: var(--primary);
}
.td-bar.tool {
  background: var(--run);
}
.td-bar.bad {
  background: var(--bad);
}
.td-ttft {
  position: absolute;
  top: -4px;
  bottom: -4px;
  width: 2px;
  background: var(--fg);
}
.td-ttft-key {
  display: inline-block;
  width: 2px;
  height: 12px;
  background: var(--fg);
}
.td-ticks,
.td-trace-ticks {
  position: relative;
  height: 16px;
  color: var(--muted);
  font-family: var(--mono);
  font-size: 11px;
  line-height: 16px;
}
.td-ticks span,
.td-trace-ticks span {
  position: absolute;
  transform: translateX(-50%);
}
.td-ticks span.first,
.td-trace-ticks span.first {
  transform: none;
}
.td-row-button {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 40px;
  padding: 6px 14px;
  border: 0;
  background: transparent;
  color: var(--fg);
  font-size: 13px;
  line-height: 20px;
  text-align: left;
  cursor: pointer;
}
.td-row-button.wrap {
  flex-wrap: wrap;
  gap: 4px 10px;
}
.td-noshrink {
  flex: 0 0 auto;
}
.td-row-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  padding: 0 14px 12px 34px;
}
.td-text {
  padding: 8px 12px;
  border-radius: 6px;
  background: var(--code);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.td-kv {
  display: grid;
  grid-template-columns: 80px minmax(0, 1fr);
  gap: 2px 12px;
  margin: 0;
  padding: 8px 12px;
  border-radius: 6px;
  background: var(--code);
  font-size: 12px;
  line-height: 18px;
}
.td-kv dt {
  color: var(--muted);
}
.td-kv dd {
  margin: 0;
}
.td-sha {
  font-size: 11px;
}
.td-pad {
  padding: 10px 14px;
}
.td-pad10 {
  padding: 10px 14px;
}
.td-pad20 {
  padding: 20px 16px;
}
.td-pad24 {
  padding: 24px 16px;
}
.td-h26 {
  height: 26px;
}
.td-h32 {
  height: 32px;
}
.td-log {
  margin: 0;
  padding: 0;
  list-style: none;
}
.td-event {
  display: grid;
  grid-template-columns: 52px minmax(0, 1fr);
  align-items: start;
  column-gap: 10px;
  padding: 8px 14px;
}
.td-at {
  font-size: 11px;
  line-height: 20px;
}
.td-tool-name {
  font-size: 13px;
}
.td-target {
  flex: 0 1 auto;
}
.td-tool-error {
  font-size: 12px;
  line-height: 18px;
}
.td-reason {
  font-style: italic;
  white-space: pre-wrap;
}
.td-note {
  align-items: baseline;
  gap: 4px 8px;
}
.td-full {
  flex-basis: 100%;
}
.td-grow {
  flex: 1 1 auto;
}
.td-bad-pre {
  border-color: var(--bad);
}
.td-diff {
  overflow-x: auto;
  padding: 6px 0;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--code);
  font-family: var(--mono);
  font-size: 12px;
  line-height: 18px;
  white-space: pre;
}
.td-diff > div {
  padding: 0 10px;
}
.df-add {
  background: var(--ok-bg);
  color: var(--ok);
}
.df-del {
  background: var(--bad-bg);
  color: var(--bad);
}
.df-hunk {
  color: var(--muted);
}
.td-hidden {
  padding: 8px 14px;
  border-top: 1px solid var(--line);
  color: var(--muted);
  font-size: 12px;
}
.td-net {
  min-width: 1000px;
}
.td-net :is(.gt-head, .gt-row) {
  grid-template-columns:
    92px 44px minmax(240px, 2fr) 56px 76px minmax(150px, 1.2fr) 112px
    64px;
  align-items: center;
  padding-top: 7px;
  padding-bottom: 7px;
}
.td-net-row.blocked {
  background: var(--bad-bg);
}
.td-net-row.blocked .td-dest {
  color: var(--bad);
  font-weight: 600;
}
.td-net-legend {
  gap: 4px 12px;
  padding: 8px 14px;
  border-top: 1px solid var(--line);
}
.td-output {
  padding: 12px 16px 14px;
  font-size: 14px;
  line-height: 22px;
}
.td-trace {
  min-width: 760px;
  padding: 6px 0 10px;
}
.td-trace-row {
  display: grid;
  grid-template-columns: 232px minmax(0, 1fr) 64px;
  align-items: center;
  column-gap: 12px;
  height: 24px;
  padding: 0 14px;
}
.td-trace-head {
  height: auto;
  padding: 4px 14px;
}
.td-span-name {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--fg);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.td-span-name.d1 {
  padding-left: 14px;
}
.td-span-name.d2 {
  padding-left: 28px;
}
.td-span-name.d3 {
  padding-left: 42px;
}
.td-span-name.d4 {
  padding-left: 56px;
}
.td-span-name.d5,
.td-span-name.d6 {
  padding-left: 70px;
}
.td-track {
  position: relative;
  height: 24px;
  background: repeating-linear-gradient(
    90deg,
    transparent 0,
    transparent calc(25% - 1px),
    var(--line) calc(25% - 1px),
    var(--line) 25%
  );
}
.td-span-bar {
  position: absolute;
  top: 6px;
  height: 12px;
  min-width: 2px;
  border-radius: 2px;
}
.sp-model {
  background: var(--primary);
}
.sp-tool {
  background: var(--run);
}
.sp-out {
  background: var(--ok);
}
.sp-bad {
  background: var(--bad);
}
.sp-other {
  background: var(--neutral);
}
.td-span-detail {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 4px 14px 10px;
}
.td-side-kv {
  grid-template-columns: 64px minmax(0, 1fr);
  gap: 4px 12px;
  padding: 9px 14px;
}
.td-first {
  border-top: 0;
}
.td-base {
  align-items: baseline;
  gap: 4px 6px;
}
.td-kind {
  margin-left: 6px;
}
.td-sid {
  font-size: 11px;
}
.td-tokens {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto minmax(0, 1fr);
  gap: 0 8px;
  margin: 0;
  font-size: 12px;
  line-height: 18px;
}
.td-tokens dt {
  color: var(--muted);
}
.td-tokens dd {
  margin: 0;
}
.td-w28 {
  flex: 0 0 28px;
}
.td-closed {
  border-bottom-color: transparent;
}
.td-tool-row {
  display: grid;
  grid-template-columns: 20px minmax(0, 1fr) auto auto;
  align-items: center;
  column-gap: 8px;
  min-height: 36px;
  padding: 4px 14px;
}
.td-tool-note {
  color: var(--warn);
  font-size: 11px;
  line-height: 14px;
}
.td-tool-dur {
  min-width: 44px;
  text-align: right;
}
.td-more {
  display: flex;
  align-items: center;
  min-height: 44px;
  padding: 0 4px;
  font-weight: 500;
}
.small-link {
  font-size: 12px;
}
.text-wait {
  color: var(--wait);
}
.td-missing {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 40px 20px 32px;
  text-align: center;
}
.td-missing > svg {
  color: var(--line2);
}
.td-missing h1 {
  font-size: 16px;
  line-height: 24px;
}
.td-missing-text {
  max-width: 520px;
}
.td-id-line {
  max-width: 100%;
}
.td-center {
  justify-content: center;
  gap: 6px;
}
.td-missing-detail {
  width: 100%;
  max-width: 560px;
  text-align: left;
}
.td-dl {
  display: grid;
  grid-template-columns: 72px minmax(0, 1fr);
  gap: 2px 12px;
  margin: 6px 0 0;
  font-size: 12px;
  line-height: 18px;
}
.td-dl dt {
  color: var(--muted);
}
.td-dl dd {
  display: flex;
  flex-wrap: wrap;
  gap: 0 6px;
  margin: 0;
}
.td-after {
  padding: 40px 16px;
}
.td-skel-head {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 16px;
}
.td-skel-metric,
.td-skel-side {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.td-skel-side {
  padding: 12px 14px;
  border-top: 1px solid var(--line);
}
.td-skel-aside {
  display: block;
}
.td-skel-bars {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
}
.td-skel-jump {
  width: 72px;
  height: 24px;
  border-radius: 12px;
}
.td-sw {
  flex: 0 1 auto;
}
.td-s48 {
  width: 48px;
}
.td-s72 {
  width: 72px;
}
.td-h28 {
  height: 28px;
}
.td-skel-row {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 12px 14px;
  border-top: 1px solid var(--line);
}
.td-s40 {
  width: 40px;
}
.td-s56 {
  width: 56px;
}
.td-s64 {
  width: 64px;
}
.td-s240 {
  width: 240px;
}
.td-s280 {
  width: 280px;
  height: 20px;
}
.sk.tag {
  height: 20px;
}
.td-h18 {
  height: 18px;
}
.td-p30 {
  width: 30%;
}
.td-p50 {
  width: 50%;
}
.grow {
  flex: 1;
}
@media (max-width: 720px) {
  .td-stack,
  .td-main,
  .td-side,
  .td-split {
    gap: 12px;
  }
  .td-side {
    order: -1;
  }
  .td-metrics {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .td-lanes {
    min-width: 520px;
  }
  .td-event {
    grid-template-columns: 44px minmax(0, 1fr);
  }
  .td-kv {
    grid-template-columns: 64px minmax(0, 1fr);
  }
  .td-side-kv {
    grid-template-columns: 72px minmax(0, 1fr);
  }
  .td-tool-row {
    min-height: 44px;
  }
}
</style>
