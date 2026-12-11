<script setup lang="ts">
import type { AdminChat } from '@tsugimori/plugin-sdk';

import { Funnel, Search } from '@lucide/vue';

import type { ChatListFilters, ChatSort, ChatStatus } from '../lib/chat.ts';

import {
  activity,
  chatHref,
  chatKey,
  chatListFiltered,
  chatListFilters,
  chatListQuery,
  chatPage,
  chatPageSize,
  chatSorts,
  chatStatuses,
  platformName,
} from '../lib/chat.ts';
import { ago } from '../lib/time.ts';

const props = defineProps<{
  chats: readonly AdminChat[] | undefined;
  loading: boolean;
  selected?: string;
}>();
const route = useRoute();
const { locale, m, now } = useConsole();
const l = computed(() => m.value.chat.list);
const query = ref('');

/* Filters and sort live in the URL, so a reload or a shared link keeps them. */
const filters = computed(() => chatListFilters(route.query));
const listQuery = computed(() => chatListQuery(filters.value));
const filtered = computed(() => chatListFiltered(filters.value));
function apply(next: ChatListFilters) {
  return navigateTo(
    { path: route.path, query: chatListQuery(next), hash: route.hash },
    { replace: true },
  );
}
/** Clears the platform and status; the sort is not a filter and stays. */
function clear() {
  return apply({ sort: filters.value.sort });
}
const platform = computed({
  get: () => filters.value.platform ?? '',
  set: (value: string) => {
    const { platform: _, ...rest } = filters.value;
    void apply(value ? { ...rest, platform: value } : rest);
  },
});
const status = computed({
  get: () => filters.value.status ?? '',
  set: (value: '' | ChatStatus) => {
    const { status: _, ...rest } = filters.value;
    void apply(value ? { ...rest, status: value } : rest);
  },
});
const sort = computed({
  get: () => filters.value.sort,
  set: (value: ChatSort) => void apply({ ...filters.value, sort: value }),
});
const platformOptions = computed(() => {
  const chats = props.chats ?? [];
  const kinds = [
    ...new Set([
      ...chats.map((chat) => chat.platform),
      ...(filters.value.platform ? [filters.value.platform] : []),
    ]),
  ].sort();
  return [
    { value: '', label: l.value.filters.all },
    ...kinds.map((kind) => ({
      value: kind,
      label: platformName(kind),
      count: chats.filter((chat) => chat.platform === kind).length,
    })),
  ];
});
const statusOptions = computed(() => [
  { value: '' as const, label: l.value.filters.all },
  ...chatStatuses.map((value) => ({
    value,
    label: l.value.filters.statuses[value],
  })),
]);
const sortOptions = computed(() =>
  chatSorts.map((value) => ({ value, label: l.value.sorts[value] })),
);
/** What the empty list was filtered by, such as `平台：LINE · 狀態：有待核准`. */
const noMatchNote = computed(() => {
  const f = l.value.filters;
  const value = filters.value;
  return l.value.noMatchNote(
    [
      query.value.trim() ? f.searched(query.value.trim()) : '',
      value.platform ? f.is(f.platform, platformName(value.platform)) : '',
      value.status ? f.is(f.status, f.statuses[value.status]) : '',
    ].filter(Boolean),
    props.chats?.length ?? 0,
  );
});

/* The list loads the next chats as its end scrolls into view. */
const limit = ref(chatPageSize);
// A new search or filter starts from the first batch; opening a chat does not.
watch(
  [query, () => JSON.stringify(listQuery.value)],
  () => (limit.value = chatPageSize),
);
const page = computed(() =>
  chatPage(props.chats ?? [], {
    filters: filters.value,
    limit: limit.value,
    locale: locale.value,
    query: query.value,
    selected: props.selected,
  }),
);
const shown = computed(() => page.value.shown);
const end = useTemplateRef<HTMLElement>('end');
let observer: IntersectionObserver | undefined;
function observe() {
  observer?.disconnect();
  // Observing again reports the current state, so a batch that leaves the
  // end in view loads the next one.
  if (end.value && page.value.rest) observer?.observe(end.value);
}
onMounted(() => {
  observer = new IntersectionObserver(
    (entries) => {
      if (entries.some(({ isIntersecting }) => isIntersecting))
        limit.value += chatPageSize;
    },
    { rootMargin: '0px 0px 200px 0px' },
  );
  observe();
});
watch([end, () => shown.value.length, () => page.value.rest], () =>
  nextTick(observe),
);
onBeforeUnmount(() => observer?.disconnect());

const titles = computed(() => ({
  fresh: l.value.fresh,
  today: l.value.today,
  stale: l.value.stale,
  none: l.value.none,
}));
function preview(chat: AdminChat) {
  if (!chat.preview) return l.value.none;
  return chat.preview.sender
    ? `${chat.preview.sender} · ${chat.preview.text}`
    : chat.preview.text;
}
</script>

<template>
  <aside class="card chat-list" :aria-label="l.label">
    <div class="chat-list-head">
      <label class="chat-search">
        <Search :size="13" aria-hidden="true" />
        <input
          v-model="query"
          type="search"
          :aria-label="l.search"
          :placeholder="l.placeholder"
        />
      </label>
      <div class="chat-filters" role="group" :aria-label="l.filters.label">
        <FilterMenu
          v-model="platform"
          :class="{ 'is-on': filters.platform }"
          :label="l.filters.platform"
          :options="platformOptions"
        />
        <FilterMenu
          v-model="status"
          :class="{ 'is-on': filters.status }"
          :label="l.filters.status"
          :options="statusOptions"
        />
        <FilterMenu v-model="sort" :label="l.sort" :options="sortOptions" />
        <button
          v-if="filtered"
          type="button"
          class="chat-link small"
          @click="clear"
        >
          {{ l.filters.clear }}
        </button>
      </div>
    </div>
    <div class="chat-list-rooms">
      <div v-if="loading && !chats" role="status" :aria-label="m.loading">
        <div v-for="n in 8" :key="n" class="chat-room-skeleton">
          <span class="skeleton" />
          <span class="skeleton short" />
        </div>
      </div>
      <template v-else>
        <NuxtLink
          v-for="chat in shown"
          :key="chatKey(chat)"
          :to="{ path: chatHref(chat), query: listQuery }"
          class="chat-room"
          :aria-current="selected === chatKey(chat) ? 'page' : undefined"
        >
          <span class="chat-room-line">
            <span
              class="chat-dot"
              :class="`act-${activity(chat, now || Date.now())}`"
              :title="titles[activity(chat, now || Date.now())]"
            />
            <span class="chat-room-name">{{ chat.title || chat.chatId }}</span>
            <span
              v-if="chat.pendingApprovals"
              class="badge tone-warn chat-mini"
              :title="l.pending(chat.pendingApprovals)"
              :aria-label="l.pending(chat.pendingApprovals)"
              >{{ chat.pendingApprovals }}</span
            >
            <span
              v-if="chat.threadId"
              class="badge chat-outline chat-mini"
              :title="l.topic(chat.threadId)"
              >{{ chat.threadId }}</span
            >
            <span class="grow" />
            <span v-if="chat.lastActivity" class="small muted nowrap">{{
              ago(chat.lastActivity, now || Date.now(), locale)
            }}</span>
          </span>
          <span class="chat-room-line chat-room-sub">
            <span class="chat-room-preview">{{ preview(chat) }}</span>
            <span class="badge tone-neutral chat-mini">{{
              platformName(chat.platform)
            }}</span>
          </span>
        </NuxtLink>
        <div v-if="!page.total" class="chat-list-none" role="status">
          <Funnel :size="32" :stroke-width="1.5" aria-hidden="true" />
          <strong>{{ l.noMatch }}</strong>
          <span class="small">{{ noMatchNote }}</span>
          <button v-if="filtered" type="button" class="chat-btn" @click="clear">
            {{ l.filters.clear }}
          </button>
        </div>
        <div v-else class="chat-list-foot small muted" role="status">
          <span v-if="page.rest" ref="end">{{
            l.some(shown.length, page.total)
          }}</span>
          <span v-else>{{ l.all(page.total) }}</span>
        </div>
      </template>
    </div>
  </aside>
</template>
