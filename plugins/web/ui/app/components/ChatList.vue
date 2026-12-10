<script setup lang="ts">
import type { AdminChat } from '@tsugimori/plugin-sdk';

import { Search } from '@lucide/vue';

import {
  activity,
  chatHref,
  chatKey,
  matchesSearch,
  platformName,
} from '../lib/chat.ts';
import { ago } from '../lib/time.ts';

const props = defineProps<{
  chats: readonly AdminChat[] | undefined;
  loading: boolean;
  selected?: string;
}>();
const { locale, m, now } = useConsole();
const query = ref('');
const shown = computed(() =>
  (props.chats ?? []).filter((chat) => matchesSearch(chat, query.value)),
);
const titles = computed(() => ({
  fresh: m.value.chat.list.fresh,
  today: m.value.chat.list.today,
  stale: m.value.chat.list.stale,
  none: m.value.chat.list.none,
}));
function preview(chat: AdminChat) {
  if (!chat.preview) return m.value.chat.list.none;
  return chat.preview.sender
    ? `${chat.preview.sender} · ${chat.preview.text}`
    : chat.preview.text;
}
</script>

<template>
  <aside class="card chat-list" :aria-label="m.chat.list.label">
    <div class="chat-list-head">
      <label class="chat-search">
        <Search :size="13" aria-hidden="true" />
        <input
          v-model="query"
          type="search"
          :aria-label="m.chat.list.search"
          :placeholder="m.chat.list.placeholder"
        />
      </label>
      <div class="row small muted">
        <span>{{ m.chat.list.sort }}</span>
        <span class="grow" />
        <span v-if="!loading">{{ m.chat.list.count(shown.length) }}</span>
      </div>
    </div>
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
        :to="chatHref(chat)"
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
            :title="m.chat.list.pending(chat.pendingApprovals)"
            :aria-label="m.chat.list.pending(chat.pendingApprovals)"
            >{{ chat.pendingApprovals }}</span
          >
          <span
            v-if="chat.threadId"
            class="badge chat-outline chat-mini"
            :title="m.chat.list.topic(chat.threadId)"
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
      <div class="chat-list-foot small muted">
        {{
          shown.length || !query
            ? m.chat.list.all(shown.length)
            : m.chat.list.noMatch
        }}
      </div>
    </template>
  </aside>
</template>
