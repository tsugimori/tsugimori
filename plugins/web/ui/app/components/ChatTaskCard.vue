<script setup lang="ts">
import type { AdminTask } from '@tsugimori/plugin-sdk';

import { ChevronDown } from '@lucide/vue';

import {
  cacheHit,
  compact,
  seconds,
  taskHref,
  taskLanes,
  taskState,
  taskTone,
} from '../lib/chat.ts';
import { duration } from '../lib/time.ts';

const props = defineProps<{ task: AdminTask }>();
const emit = defineEmits<{ pending: [] }>();
const { locale, m, now } = useConsole();
const open = ref(false);
const state = computed(() => taskState(props.task));
/** The card shows the run state; a pending approval has its own badge. */
const status = computed(() =>
  state.value === 'approval' ? props.task.status : state.value,
);
const lanes = computed(() => taskLanes(props.task, now.value || Date.now()));
const pendingTool = computed(() =>
  props.task.tools.find(({ status }) => status === 'pending-approval'),
);
const meta = computed(() => {
  const { agentId, finishedAt, model, startedAt, createdAt, tools } =
    props.task;
  const start = startedAt ?? createdAt;
  return m.value.chat.task.meta(
    [
      finishedAt === null
        ? m.value.chat.task.running
        : seconds(finishedAt - start, locale.value),
      agentId,
      model,
      m.value.chat.task.tools(tools.length),
    ].filter((part): part is string => Boolean(part)),
  );
});
const tokens = computed(() => {
  const { inputTokens, outputTokens } = props.task;
  if (inputTokens == null || outputTokens == null) return;
  return m.value.chat.task.tokens(
    compact(inputTokens),
    compact(outputTokens),
    cacheHit(props.task),
  );
});
function toolTone(status: AdminTask['tools'][number]['status']) {
  if (status === 'ok') return 'ok';
  if (status === 'pending-approval') return 'warn';
  if (status === 'error' || status === 'denied') return 'bad';
  return 'run';
}
function toolDuration(tool: AdminTask['tools'][number]) {
  return tool.endedAt === null
    ? m.value.chat.task.running
    : seconds(tool.endedAt - tool.startedAt, locale.value);
}
</script>

<template>
  <div class="chat-task">
    <div class="chat-task-head">
      <StatusBadge
        :text="m.chat.taskStatus[status] ?? task.status"
        :tone="taskTone(status)"
      />
      <span v-if="pendingTool" class="badge tone-warn">{{
        m.chat.task.waiting(1)
      }}</span>
      <NuxtLink :to="taskHref(task.id)" class="mono">{{ task.id }}</NuxtLink>
      <span class="small muted">{{ meta }}</span>
      <span v-if="tokens" class="small muted">{{ tokens }}</span>
      <span class="grow" />
      <button
        v-if="task.tools.length"
        type="button"
        class="chat-link small"
        :aria-expanded="open"
        @click="open = !open"
      >
        {{ open ? m.chat.task.collapse : m.chat.task.expand }}
        <ChevronDown
          :size="12"
          aria-hidden="true"
          :class="{ 'chat-rot': open }"
        />
      </button>
    </div>
    <div
      v-if="lanes.model.length || lanes.tools.length"
      class="chat-lanes"
      role="img"
      :aria-label="m.chat.lanes.label"
    >
      <template v-if="lanes.model.length">
        <span class="tiny muted">{{ m.chat.lanes.model }}</span>
        <ChatLane :segments="lanes.model" />
      </template>
      <template v-if="lanes.tools.length">
        <span class="tiny muted">{{ m.chat.lanes.tools }}</span>
        <ChatLane :segments="lanes.tools" />
      </template>
    </div>
    <div v-if="pendingTool" class="chat-task-note text-warn small">
      <span>{{
        m.chat.task.pendingNote(
          pendingTool.name,
          duration((now || Date.now()) - pendingTool.startedAt, locale),
        )
      }}</span>
      <a href="#ch-pend" class="hide-wide" @click="emit('pending')">{{
        m.chat.task.pendingLinkPhone
      }}</a>
      <a href="#ch-pend" class="hide-narrow">{{ m.chat.task.pendingLink }}</a>
    </div>
    <div v-else-if="state === 'silent'" class="chat-task-note small text-wait">
      {{ m.chat.task.silent }}
    </div>
    <div v-else-if="task.error" class="chat-task-note small text-bad">
      {{ m.chat.task.error(task.error) }}
    </div>
    <div v-if="open">
      <div
        v-for="tool in task.tools"
        :key="tool.seq"
        class="chat-tool"
        :class="{ waiting: tool.status === 'pending-approval' }"
      >
        <span class="mono">{{ tool.name }}</span>
        <span class="chat-tool-desc small muted">{{ tool.argsPreview }}</span>
        <span class="small muted">{{ toolDuration(tool) }}</span>
        <span class="badge" :class="`tone-${toolTone(tool.status)}`">{{
          m.chat.toolStatus[tool.status ?? 'running'] ?? tool.status
        }}</span>
      </div>
    </div>
  </div>
</template>
