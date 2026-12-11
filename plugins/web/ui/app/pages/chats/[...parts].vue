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
  CircleAlert,
  Info,
  Check,
  LoaderCircle,
  Lock,
  MessageSquare,
  MessageSquareText,
  Send,
  X,
} from '@lucide/vue';

import type { ChatWriteFailure } from '../../composables/useChatFeedback.ts';
import type { ChatMessage, SentCommand } from '../../lib/chat.ts';

import { getJson } from '../../lib/api.ts';
import {
  chatKey,
  commandProgress,
  platformName,
  retriggerState,
  timeline,
} from '../../lib/chat.ts';
import { ago, clock, dateTime, zoneName } from '../../lib/time.ts';

const route = useRoute();
const { locale, m, now, owner, zone } = useConsole();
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
const feedback = provideChatFeedback(() =>
  Promise.all([conversation.refresh(), details.refresh(), rooms.refresh()]),
);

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
    sent.value = undefined;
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
const items = computed(() =>
  timeline(messages.value, tasks.value, dayKey).map((item) => ({
    ...item,
    retrigger: retriggerState(item.message, item.tasks),
  })),
);
/** The newest message the owner can re-trigger shows what that does. */
const retriggerFocus = computed(
  () =>
    items.value.findLast(({ retrigger }) => retrigger === 'ready')?.message.seq,
);

/* The owner's private command as a chat member. */
const draft = ref('');
const as = ref<string>();
const composing = ref(false);
/** The last command sent here, followed until its reply arrives. */
const sent = ref<SentCommand>();
const progress = computed(
  () => sent.value && commandProgress(sent.value, messages.value, tasks.value),
);
const composeFailure = ref<ChatWriteFailure>();
const composedNote = ref<HTMLElement>();
const members = computed(() => details.data.value?.members ?? []);
watch(
  members,
  (list) => {
    if (!list.some(({ userId }) => userId === as.value))
      as.value = (list.find(({ owner }) => owner) ?? list[0])?.userId;
  },
  { immediate: true },
);
async function sendCommand() {
  const ref = selected.value;
  const text = draft.value.trim();
  if (!ref || !text || !as.value || composing.value) return;
  composing.value = true;
  sent.value = undefined;
  composeFailure.value = undefined;
  const after = Math.max(0, ...messages.value.map(({ seq }) => seq));
  const result = await feedback.write<{ taskId?: string }>(
    '/api/chat/command',
    {
      adapter: ref.adapterId,
      chat: ref.chatId,
      userId: as.value,
      text,
    },
  );
  composing.value = false;
  if (result.ok) {
    draft.value = '';
    sent.value = {
      after,
      ...(result.data.taskId && { taskId: result.data.taskId }),
    };
    await nextTick();
    composedNote.value?.scrollIntoView({ block: 'nearest' });
  } else {
    composeFailure.value = result.failure;
    feedback.toast(false, t.value.write.composer.failed, result.failure.reason);
  }
}
function composeKey(event: KeyboardEvent) {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    void sendCommand();
  }
}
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
  const system = message.replySystemMessage;
  // A bot system message stays out of the list: show what the reply kept.
  if (system && message.replyTo)
    return {
      who: data.value?.chat.route.agentId ?? t.value.bot,
      text: system.text ?? system.description,
      system: {
        description: system.description,
        id: message.replyTo,
        notSaved: system.notSaved,
      },
    };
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
  const part = (options: Intl.DateTimeFormatOptions, type: string) =>
    new Intl.DateTimeFormat(locale.value, { timeZone: zone.value, ...options })
      .formatToParts(date)
      .find((item) => item.type === type)?.value ?? '';
  const label = t.value.date({
    day: part({ day: 'numeric' }, 'day'),
    month: part({ month: 'numeric' }, 'month'),
    monthName: part({ month: 'long' }, 'month'),
    weekday: part({ weekday: 'short' }, 'weekday'),
  });
  return today ? t.value.today(label) : label;
}

const chat = computed(() => data.value?.chat);
/** The chat as the list has it, to name it while its own data fails. */
const listed = computed(() =>
  rooms.data.value?.find(
    (room) => selected.value && chatKey(room) === chatKey(selected.value),
  ),
);
const head = computed(() => chat.value ?? listed.value);
const errorCopied = ref(false);
async function copyError() {
  const value = error.value;
  if (!value) return;
  await navigator.clipboard.writeText(
    JSON.stringify(
      {
        status: value.status,
        path: value.path,
        at: new Date(value.at).toISOString(),
        error: value.key,
        body: value.body,
      },
      null,
      2,
    ),
  );
  errorCopied.value = true;
}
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
/** The chat is still loading: the design's skeleton in the center and the side. */
const loading = computed(() =>
  Boolean(selected.value && !error.value && !ready.value),
);
const skeletonWidths = ['62%', '48%', '71%', '55%', '40%', '66%', '52%', '58%'];
/*
 * The details column stays in view beside a long conversation: it sticks
 * below the console's sticky header and scrolls on its own (see chat.css).
 */
const stickyTop = ref(0);
let headObserver: ResizeObserver | undefined;
onMounted(() => {
  const heads = [...document.querySelectorAll('header')].filter((element) =>
    ['fixed', 'sticky'].includes(getComputedStyle(element).position),
  );
  const measure = () =>
    (stickyTop.value = Math.max(
      0,
      ...heads.map((element) => element.getBoundingClientRect().height),
    ));
  headObserver = new ResizeObserver(measure);
  for (const element of heads) headObserver.observe(element);
  measure();
});
onBeforeUnmount(() => headObserver?.disconnect());
function openPending() {
  drawer.value = true;
  void nextTick(() =>
    document.getElementById('ch-pend')?.scrollIntoView({ block: 'start' }),
  );
}
</script>

<template>
  <div
    class="chats"
    :class="{ 'has-room': selected, 'drawer-open': drawer }"
    :style="{ '--chats-top': stickyTop + 'px' }"
  >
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

    <div v-else class="chats-grid" :class="{ 'with-side': ready || loading }">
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
        <div v-if="!chat && !error" role="status" :aria-label="m.loading">
          <div class="chats-sk-head">
            <span class="skeleton" style="width: 180px; height: 16px" />
            <span class="skeleton" style="width: 260px; height: 10px" />
          </div>
          <div class="chats-sk-tabs">
            <span class="skeleton" style="width: 64px" />
            <span class="skeleton" style="width: 56px" />
          </div>
          <div v-for="w in skeletonWidths" :key="w" class="chats-sk-msg">
            <span class="skeleton chats-sk-av" />
            <span class="chats-sk-lines">
              <span class="skeleton" style="width: 120px" />
              <span class="skeleton" :style="{ width: w }" />
              <span class="skeleton" style="width: 110px; height: 16px" />
            </span>
          </div>
        </div>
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
                  {{ head?.title || selected.chatId }}
                </h2>
                <span v-if="head?.threadId" class="badge chat-outline">{{
                  head.threadId
                }}</span>
                <span v-if="head" class="badge tone-neutral">{{
                  platformName(head.platform)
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
            <div class="notice bad chats-error-box" role="alert">
              <CircleAlert :size="18" aria-hidden="true" />
              <div class="chats-error-text">
                <strong class="text-bad">{{ t.error.title }}</strong>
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
              <div class="row">
                <button type="button" class="chat-btn primary" @click="retry">
                  {{ m.retry }}
                </button>
                <button type="button" class="chat-btn" @click="copyError">
                  {{ errorCopied ? m.copied : m.copyError }}
                </button>
              </div>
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
                  :retrigger="item.retrigger"
                  :retrigger-note="item.message.seq === retriggerFocus"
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
            <form
              v-if="owner"
              class="chats-composer"
              @submit.prevent="sendCommand"
            >
              <div class="chats-composer-head">
                <label for="chat-as" class="nowrap">{{
                  t.write.composer.as
                }}</label>
                <select id="chat-as" v-model="as" :disabled="composing">
                  <option
                    v-for="member in members"
                    :key="member.userId"
                    :value="member.userId"
                  >
                    {{
                      member.owner
                        ? t.write.composer.owner(
                            member.display || member.userId,
                          )
                        : member.display || member.userId
                    }}
                  </option>
                </select>
                <span id="chat-composer-to" class="chats-composer-note"
                  ><template
                    v-for="(part, index) in t.write.composer.note(
                      chat.route.agentId ?? t.bot,
                      chat.title || chat.chatId,
                    )"
                    :key="index"
                    ><b v-if="index % 2">{{ part }}</b
                    ><template v-else>{{ part }}</template></template
                  ></span
                >
                <span class="grow" />
                <span class="nowrap chats-composer-keys"
                  >{{ t.write.composer.keys.newline }}<kbd>Ctrl</kbd> /
                  <kbd>⌘</kbd> + <kbd>Enter</kbd
                  >{{ t.write.composer.keys.send }}</span
                >
              </div>
              <div class="chats-composer-row">
                <textarea
                  v-model="draft"
                  rows="3"
                  :aria-label="t.write.composer.label"
                  aria-describedby="chat-composer-to"
                  :placeholder="t.write.composer.placeholder"
                  :disabled="composing"
                  @keydown="composeKey"
                />
                <button
                  type="submit"
                  class="chat-btn primary"
                  :disabled="composing || !draft.trim() || !as"
                  :aria-busy="composing"
                >
                  <LoaderCircle
                    v-if="composing"
                    :size="14"
                    aria-hidden="true"
                    class="chat-spin"
                  />
                  <Send v-else :size="14" aria-hidden="true" />
                  {{
                    composing ? t.write.composer.sending : t.write.composer.send
                  }}
                </button>
              </div>
              <ChatWriteError
                v-if="composeFailure"
                :failure="composeFailure"
                :title="composeFailure.reason"
              />
              <div
                v-else-if="progress"
                ref="composedNote"
                class="chats-composer-ok"
                :class="`is-${progress}`"
                role="status"
              >
                <CircleAlert
                  v-if="progress === 'failed'"
                  :size="13"
                  aria-hidden="true"
                />
                <Check v-else :size="13" aria-hidden="true" />
                {{
                  progress === 'sent'
                    ? t.write.composer.ok
                    : t.write.composer.progress[progress]
                }}
              </div>
            </form>
            <div v-else class="chats-foot small muted">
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

      <div
        v-if="loading"
        class="chats-side-wrap chats-side-loading"
        role="status"
        :aria-label="m.loading"
      >
        <div v-for="w in ['70%', '60%', '76%', '52%']" :key="w" class="card">
          <div class="card-head">
            <span class="skeleton" style="width: 72px" />
          </div>
          <div class="chats-sk-lines chats-sk-card">
            <span class="skeleton" :style="{ width: w }" />
            <span class="skeleton" style="width: 50%" />
            <span class="skeleton" style="width: 64%" />
          </div>
        </div>
      </div>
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
    <ChatFeedback />
  </div>
</template>
