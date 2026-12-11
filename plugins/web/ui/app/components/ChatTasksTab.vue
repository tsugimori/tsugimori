<script setup lang="ts">
import type {
  AdminTaskPage,
  AdminTaskSummary,
  ChatRef,
} from '@tsugimori/plugin-sdk';

import { getJson } from '../lib/api.ts';
import {
  chatKey,
  chatTasksHref,
  seconds,
  taskHref,
  taskState,
  taskTone,
} from '../lib/chat.ts';
import { dateTime } from '../lib/time.ts';

const props = defineProps<{
  chat: ChatRef;
  /** Every task of the chat, for how many are left to load. */
  total?: number;
}>();
const { locale, m, now, zone } = useConsole();
const path = (cursor?: string) =>
  '/api/tasks?' +
  new URLSearchParams({
    chat: chatKey(props.chat),
    limit: '25',
    ...(cursor && { cursor }),
  });
const page = useApi<AdminTaskPage>(() => path());
const extra = shallowRef<AdminTaskSummary[]>([]);
const cursor = ref<string | null>();
const loadingMore = ref(false);
watch(
  () => page.data.value,
  (value) => {
    extra.value = [];
    cursor.value = value?.nextCursor;
  },
);
const rows = computed(() => [
  ...(page.data.value?.tasks ?? []),
  ...extra.value,
]);
async function more() {
  if (!cursor.value || loadingMore.value) return;
  loadingMore.value = true;
  try {
    const next = await getJson<AdminTaskPage>(path(cursor.value));
    extra.value = [...extra.value, ...next.tasks];
    cursor.value = next.nextCursor;
  } finally {
    loadingMore.value = false;
  }
}
function state(row: AdminTaskSummary) {
  return taskState({ ...row, tools: [] });
}
function took(row: AdminTaskSummary) {
  return row.durationMs === null
    ? m.value.chat.task.running
    : seconds(row.durationMs, locale.value);
}
</script>

<template>
  <div>
    <div class="chat-tasks-head">
      <span class="small muted">{{ m.chat.tasks.caption }}</span>
      <span class="grow" />
      <NuxtLink :to="chatTasksHref(chat)">{{ m.chat.tasks.filter }}</NuxtLink>
    </div>
    <LoadError
      v-if="page.error.value && !page.data.value"
      :error="page.error.value"
      @retry="page.refresh()"
    />
    <LoadingRows v-else-if="!page.data.value" :rows="6" />
    <p v-else-if="!rows.length" class="empty">{{ m.chat.tasks.none }}</p>
    <template v-else>
      <div class="table-scroll hide-phone">
        <table class="data-table">
          <thead>
            <tr>
              <th>{{ m.chat.tasks.status }}</th>
              <th>{{ m.chat.tasks.task }}</th>
              <th>{{ m.chat.tasks.trigger }}</th>
              <th>{{ m.chat.tasks.message }}</th>
              <th>{{ m.chat.tasks.start }}</th>
              <th class="num">{{ m.chat.tasks.duration }}</th>
              <th class="num">{{ m.chat.tasks.tools }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in rows" :key="row.id">
              <td>
                <StatusBadge
                  :text="m.chat.taskStatus[state(row)] ?? row.status"
                  :tone="taskTone(state(row))"
                />
              </td>
              <td>
                <NuxtLink :to="taskHref(row.id)" class="mono">{{
                  row.id
                }}</NuxtLink>
              </td>
              <td class="nowrap">
                <template v-if="row.triggerReason"
                  >{{ m.chat.reason[row.triggerReason] }}
                  <code class="chat-code">{{
                    row.triggerReason
                  }}</code></template
                >
              </td>
              <td class="chat-cell-text muted">{{ row.triggerText }}</td>
              <td class="nowrap">
                {{ dateTime(row.createdAt, zone, now || Date.now()) }}
              </td>
              <td class="num nowrap">{{ took(row) }}</td>
              <td class="num">{{ row.toolCount }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="hide-wide-table">
        <NuxtLink
          v-for="row in rows"
          :key="row.id"
          :to="taskHref(row.id)"
          class="chat-room chat-task-row"
        >
          <span class="chat-room-line">
            <StatusBadge
              :text="m.chat.taskStatus[state(row)] ?? row.status"
              :tone="taskTone(state(row))"
            />
            <span class="mono text-primary">{{ row.id }}</span>
            <span class="grow" />
            <span class="small muted">{{
              dateTime(row.createdAt, zone, now || Date.now())
            }}</span>
          </span>
          <span class="chat-room-preview"
            >{{ row.triggerReason ? m.chat.reason[row.triggerReason] : '' }} ·
            {{ row.triggerText }}</span
          >
          <span class="small muted">{{
            m.chat.tasks.card(took(row), row.toolCount)
          }}</span>
        </NuxtLink>
      </div>
      <div v-if="cursor" class="chat-more">
        <button
          type="button"
          class="chat-btn"
          :disabled="loadingMore"
          @click="more"
        >
          {{
            loadingMore
              ? m.loading
              : m.chat.tasks.more(Math.max(0, (total ?? 0) - rows.length))
          }}
        </button>
      </div>
    </template>
  </div>
</template>
