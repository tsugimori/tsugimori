<script setup lang="ts">
import type {
  AdminChat,
  AdminChatDetails,
  AdminConversation,
} from '@tsugimori/plugin-sdk';

import {
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Info,
  Lock,
  MessageSquare,
  MessageSquareText,
  TriangleAlert,
  X,
} from '@lucide/vue';

import type { ChatMessage } from '../../lib/chat.ts';

import { getJson } from '../../lib/api.ts';
import { chatHref, chatKey, platformName, timeline } from '../../lib/chat.ts';
import { ago, clock, dateTime, zoneName } from '../../lib/time.ts';

const route = useRoute();
const { locale, m, now, zone } = useConsole();
const t = computed(() => m.value.chat);
useHead({ title: () => t.value.title });

const selected = computed(() => {
  const parts = route.params.parts;
  const [adapterId, chatId] = Array.isArray(parts) ? parts : [parts];
  return adapterId && chatId ? { adapterId, chatId } : undefined;
});
const query = (ref: { adapterId: string; chatId: string }) =>
  new URLSearchParams({ adapter: ref.adapterId, id: ref.chatId });
const rooms = useApi<AdminChat[]>(() => '/api/chats');
const conversation = useApi<AdminConversation>(() =>
  selected.value ? '/api/chat?' + query(selected.value) : undefined,
);
const details = useApi<AdminChatDetails>(() =>
  selected.value ? '/api/chat/details?' + query(selected.value) : undefined,
);
const error = computed(() => conversation.error.value ?? details.error.value);
function retry() {
  void conversation.refresh();
  void details.refresh();
}

const tab = ref<'messages' | 'tasks'>('messages');
const drawer = ref(false);
const errorOpen = ref(true);
// Only a different chat resets the view, not a hash change such as #ch-pend.
watch(
  () => selected.value && chatKey(selected.value),
  () => {
    tab.value = 'messages';
    drawer.value = false;
    earlier.value = [];
  },
);

/* Older messages: pages loaded with `before`, kept until the chat changes. */
const earlier = shallowRef<AdminConversation[]>([]);
const loadingOlder = ref(false);
const older = computed(() =>
  earlier.value.length
    ? earlier.value.at(-1)!.older
    : conversation.data.value?.older,
);
async function loadOlder() {
  const ref = selected.value;
  if (!ref || !older.value || loadingOlder.value) return;
  loadingOlder.value = true;
  try {
    const page = await getJson<AdminConversation>(
      '/api/chat?' +
        new URLSearchParams({
          ...Object.fromEntries(query(ref)),
          before: String(older.value),
        }),
    );
    earlier.value = [...earlier.value, page];
  } catch (cause) {
    console.warn('Older messages request failed', cause);
  } finally {
    loadingOlder.value = false;
  }
}

const data = computed(() => conversation.data.value);
const messages = computed(() => {
  const all = new Map<number, ChatMessage>();
  for (const page of [...earlier.value, ...(data.value ? [data.value] : [])])
    for (const message of page.messages) all.set(message.seq, message);
  return [...all.values()];
});
const tasks = computed(() => [
  ...new Map(
    [...earlier.value, ...(data.value ? [data.value] : [])]
      .flatMap((page) => page.tasks)
      .map((task) => [task.id, task]),
  ).values(),
]);
const dayKey = (at: number) => dateTime(at, zone.value).slice(0, 10);
const items = computed(() => timeline(messages.value, tasks.value, dayKey));
const memories = computed(
  () =>
    new Map(
      (details.data.value?.members ?? []).map((member) => [
        member.userId,
        member.memory,
      ]),
    ),
);
const byMessageId = computed(
  () =>
    new Map(
      messages.value
        .filter((message) => message.messageId)
        .map((message) => [message.messageId!, message]),
    ),
);
function quote(message: ChatMessage) {
  const target = message.replyTo
    ? byMessageId.value.get(message.replyTo)
    : undefined;
  if (!target) return;
  return {
    who:
      target.direction === 'outbound'
        ? (data.value?.chat.route.agentId ?? t.value.bot)
        : target.displayName || target.userId || '',
    text: target.deleted ? t.value.deleted : target.text,
  };
}
function dayLabel(at: number) {
  const date = new Date(at);
  const today = dayKey(now.value || Date.now()) === dayKey(at);
  const label = new Intl.DateTimeFormat(locale.value, {
    timeZone: zone.value,
    month: 'long',
    day: 'numeric',
    weekday: 'short',
  }).format(date);
  return today ? t.value.today(label) : label;
}

const chat = computed(() => data.value?.chat);
/** The server-rendered plain history of the chat, readable without scripts. */
const historyHref = computed(() =>
  selected.value
    ? chatHref(selected.value) + '?view=history#newest'
    : undefined,
);
const pendingCount = computed(
  () =>
    (data.value?.approvals ?? []).filter(({ status }) => status === 'pending')
      .length,
);
const sub = computed(() => {
  const value = chat.value;
  if (!value) return '';
  const h = t.value.header;
  return [
    h.kind[value.kind] ?? value.kind,
    details.data.value ? h.members(details.data.value.members.length) : '',
    value.route.agentId ? h.agent(value.route.agentId) : '',
    value.allowlisted ? '' : h.notAllowlisted,
    value.lastActivity
      ? h.last(ago(value.lastActivity, now.value || Date.now(), locale.value))
      : '',
  ]
    .filter(Boolean)
    .join(' · ');
});
const updated = computed(() => {
  const at = rooms.loadedAt.value;
  if (!at) return m.value.loading;
  const time = clock(at, zone.value);
  const place = zoneName(zone.value, locale.value);
  return rooms.error.value
    ? t.value.lastOk(time, place)
    : t.value.updated(time, place);
});
const noRooms = computed(
  () => rooms.data.value !== undefined && rooms.data.value.length === 0,
);
const ready = computed(() =>
  Boolean(data.value && details.data.value && !error.value),
);
function openPending() {
  drawer.value = true;
  void nextTick(() =>
    document.getElementById('ch-pend')?.scrollIntoView({ block: 'start' }),
  );
}
</script>

<template>
  <div class="chats" :class="{ 'has-room': selected, 'drawer-open': drawer }">
    <div class="chats-title">
      <h1>{{ t.title }}</h1>
      <span class="small muted">{{ updated }}</span>
    </div>

    <ErrorPanel
      v-if="rooms.error.value && !rooms.data.value"
      :error="rooms.error.value"
      @retry="rooms.refresh()"
    />
    <section v-else-if="noRooms" class="card chats-none">
      <MessageSquare :size="40" aria-hidden="true" class="muted" />
      <h2>{{ t.noRooms.title }}</h2>
      <p>{{ t.noRooms.body }}</p>
      <p class="small">
        {{ t.noRooms.hintBefore
        }}<NuxtLink to="/overview">{{ t.noRooms.hintLink }}</NuxtLink
        >{{ t.noRooms.hintAfter }}
      </p>
    </section>

    <div v-else class="chats-grid" :class="{ 'with-side': ready }">
      <ChatList
        :chats="rooms.data.value"
        :loading="rooms.pending.value"
        :selected="selected && chatKey(selected)"
      />

      <section
        v-if="!selected"
        class="card chats-center chats-noselect"
        :aria-label="t.noSelection.title"
      >
        <MessageSquareText :size="40" aria-hidden="true" class="muted" />
        <strong>{{ t.noSelection.title }}</strong>
        <span>{{ t.noSelection.body }}</span>
      </section>

      <section v-else class="card chats-center">
        <template v-if="!chat && !error">
          <LoadingRows :rows="8" />
        </template>
        <template v-else>
          <div class="chats-head">
            <NuxtLink
              to="/chats"
              class="chats-back"
              :aria-label="t.header.back"
              :title="t.header.back"
            >
              <ChevronLeft :size="20" aria-hidden="true" />
            </NuxtLink>
            <div class="grow">
              <div class="row nowrap-row">
                <h2 class="chats-name">
                  {{ chat?.title || selected.chatId }}
                </h2>
                <span v-if="chat?.threadId" class="badge chat-outline">{{
                  chat.threadId
                }}</span>
                <span v-if="chat" class="badge tone-neutral">{{
                  platformName(chat.platform)
                }}</span>
              </div>
              <span class="small muted chats-sub">{{ sub }}</span>
            </div>
            <button
              v-if="ready"
              type="button"
              class="chat-btn chats-details-btn"
              :aria-expanded="drawer"
              @click="drawer = true"
            >
              <Info :size="14" aria-hidden="true" />
              {{ t.header.details }}
              <span v-if="pendingCount" class="badge tone-warn chat-mini">{{
                pendingCount
              }}</span>
            </button>
          </div>

          <div
            class="tabs chats-tabs"
            role="tablist"
            :aria-label="t.tabs.label"
          >
            <button
              type="button"
              role="tab"
              :aria-selected="tab === 'messages'"
              @click="tab = 'messages'"
            >
              {{ t.tabs.messages
              }}<span class="n">{{
                error ? '—' : (chat?.messageCount ?? '')
              }}</span>
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="tab === 'tasks'"
              @click="tab = 'tasks'"
            >
              {{ t.tabs.tasks }}
            </button>
          </div>

          <div v-if="error" class="chats-error">
            <div class="notice bad" role="alert">
              <TriangleAlert :size="18" aria-hidden="true" />
              <div class="grow">
                <strong>{{ t.error.title }}</strong>
                <div>
                  {{
                    ['network', 'internal', 'unavailable'].includes(error.key)
                      ? t.error.unavailable
                      : (m.error.keys[error.key] ?? m.error.keys.internal)
                  }}
                </div>
                <button
                  type="button"
                  class="chat-link small fg"
                  :aria-expanded="errorOpen"
                  @click="errorOpen = !errorOpen"
                >
                  <ChevronRight
                    :size="12"
                    aria-hidden="true"
                    :class="{ 'chat-rot90': errorOpen }"
                  />
                  {{ t.error.detail }}
                </button>
                <dl v-if="errorOpen" class="chat-dl wide">
                  <dt>{{ t.error.request }}</dt>
                  <dd class="mono wrap-any">GET {{ error.path }}</dd>
                  <dt>{{ t.error.code }}</dt>
                  <dd class="mono">
                    {{ error.status || m.error.network }} · {{ error.key }}
                  </dd>
                  <dt>{{ t.error.time }}</dt>
                  <dd>
                    {{ dateTime(error.at, zone) }} ·
                    {{ zoneName(zone, locale) }}
                  </dd>
                </dl>
              </div>
              <button type="button" class="chat-btn primary" @click="retry">
                {{ m.retry }}
              </button>
            </div>
            <p class="empty">{{ t.error.after }}</p>
          </div>

          <template v-else-if="tab === 'messages' && chat">
            <div v-if="!messages.length" class="chats-empty">
              <MessageSquare :size="40" aria-hidden="true" class="muted" />
              <strong>{{ t.empty.title }}</strong>
              <span>{{ t.empty.body }}</span>
            </div>
            <div v-else class="chats-stream">
              <div class="chats-older">
                <button
                  v-if="older"
                  type="button"
                  class="chat-btn"
                  :disabled="loadingOlder"
                  @click="loadOlder"
                >
                  <ChevronUp :size="12" aria-hidden="true" />
                  {{ loadingOlder ? m.loading : t.older }}
                </button>
                <span class="small muted">{{
                  t.shown(messages.length, chat.messageCount)
                }}</span>
                <a :href="historyHref" class="small">{{ t.history }}</a>
              </div>
              <template v-for="item in items" :key="item.message.seq">
                <div v-if="item.day" class="chats-day">
                  {{ dayLabel(item.day) }}
                </div>
                <ChatMessageItem
                  :chat="chat"
                  :message="item.message"
                  :tasks="item.tasks"
                  :reply-task="item.replyTask"
                  :quote="quote(item.message)"
                  :memory="
                    item.message.userId
                      ? memories.get(item.message.userId)
                      : undefined
                  "
                  @pending="openPending"
                />
              </template>
            </div>
            <!-- #103 segment 3: the owner's command box replaces this note for the owner. -->
            <div class="chats-foot small muted">
              <Lock :size="13" aria-hidden="true" />
              {{ t.composerViewer }}
            </div>
          </template>

          <ChatTasksTab
            v-else-if="tab === 'tasks' && selected"
            :chat="selected"
          />
        </template>
      </section>

      <div v-if="ready" class="chats-side-wrap">
        <button
          type="button"
          class="chats-scrim"
          :aria-label="t.details.close"
          @click="drawer = false"
        />
        <aside class="chats-side" :aria-label="t.details.label">
          <div class="chats-drawer-head">
            <h2 class="grow">{{ t.details.title }}</h2>
            <button
              type="button"
              class="chats-close"
              :aria-label="t.details.close"
              @click="drawer = false"
            >
              <X :size="20" aria-hidden="true" />
            </button>
          </div>
          <ChatDetails :conversation="data!" :details="details.data.value!" />
        </aside>
      </div>
    </div>
  </div>
</template>
