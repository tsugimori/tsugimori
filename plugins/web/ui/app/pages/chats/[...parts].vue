<script setup lang="ts">
import type {
  AdminChat,
  AdminChatDetails,
  AdminConversation,
} from '@tsugimori/plugin-sdk';

import {
  ChevronLeft,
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
  chatListFilters,
  chatListQuery,
  commandProgress,
  keptScrollTop,
  nearEnd,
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
/** The list filters in the URL, kept when going back to the list. */
const listFilters = computed(() => chatListFilters(route.query));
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
// Only a different chat resets the view, not a hash change such as #ch-pend.
watch(
  () => selected.value && chatKey(selected.value),
  () => {
    tab.value = 'messages';
    drawer.value = false;
    earlier.value = [];
    olderFailed.value = false;
    atEnd.value = true;
    sent.value = undefined;
  },
);

/*
 * Older messages: pages loaded with `before`, kept until the chat changes.
 * The message list scrolls on its own, opens at the newest message and loads
 * the next older page when scrolled to its top (#133).
 */
const earlier = shallowRef<AdminConversation[]>([]);
const loadingOlder = ref(false);
const olderFailed = ref(false);
const scroller = useTemplateRef<HTMLElement>('scroller');
/** Whether the list shows its end, so new messages keep it there. */
const atEnd = ref(true);
const older = computed(() =>
  earlier.value.length
    ? earlier.value.at(-1)!.older
    : conversation.data.value?.older,
);
async function loadOlder() {
  const ref = selected.value;
  if (!ref || !older.value || loadingOlder.value) return;
  loadingOlder.value = true;
  olderFailed.value = false;
  try {
    const page = await getJson<AdminConversation>(
      '/api/chat?' +
        new URLSearchParams({
          ...Object.fromEntries(query(ref)),
          before: String(older.value),
        }),
    );
    if (!selected.value || chatKey(selected.value) !== chatKey(ref)) return;
    const element = scroller.value;
    const before = element && {
      scrollHeight: element.scrollHeight,
      scrollTop: element.scrollTop,
    };
    earlier.value = [...earlier.value, page];
    await nextTick();
    if (element && before)
      element.scrollTop = keptScrollTop(before, element.scrollHeight);
  } catch (cause) {
    console.warn('Older messages request failed', cause);
    olderFailed.value = true;
  } finally {
    loadingOlder.value = false;
  }
  void nextTick(fillOlder);
}
/** Loads older pages while the list is scrolled to its top or does not fill its box. */
function fillOlder() {
  const element = scroller.value;
  if (!element || olderFailed.value) return;
  if (element.scrollTop <= 120 || element.scrollHeight <= element.clientHeight)
    void loadOlder();
}
/** Set while the page itself scrolls to the end, so its scroll event keeps `atEnd`. */
let settling = false;
function onScroll() {
  const element = scroller.value;
  if (!element) return;
  if (settling) {
    settling = false;
    // The list resized while it scrolled, such as when the composer appeared.
    if (!nearEnd(element, 1)) toEnd();
    return;
  }
  atEnd.value = nearEnd(element);
  fillOlder();
}
function toEnd() {
  const element = scroller.value;
  if (!element) return;
  const end = element.scrollHeight - element.clientHeight;
  if (element.scrollTop >= end - 1) return;
  settling = true;
  element.scrollTop = end;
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
// New messages, a newly opened chat or the messages tab keep the end in view.
watch(
  [() => messages.value.at(-1)?.seq, scroller, tab],
  async () => {
    if (!atEnd.value) return;
    await nextTick();
    toEnd();
    fillOlder();
  },
  { flush: 'post' },
);
// Content that grows after it renders, such as expanded tools or loaded
// fonts, keeps the end in view too while the reader is there.
let contentObserver: ResizeObserver | undefined;
watch(
  [scroller, () => messages.value.length > 0],
  ([element]) => {
    contentObserver?.disconnect();
    if (!element) return;
    contentObserver ??= new ResizeObserver(() => {
      if (atEnd.value) toEnd();
    });
    // The list itself resizes too, such as when the composer appears.
    contentObserver.observe(element);
    for (const child of element.children) contentObserver.observe(child);
  },
  { flush: 'post' },
);
onBeforeUnmount(() => contentObserver?.disconnect());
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
 * The three columns stick below the console's sticky header and fill the
 * rest of the window, so the page keeps the window's height and each column
 * scrolls on its own (see chat.css, #133).
 */
const stickyTop = ref(0);
/** The columns' height that fits the window below the page title. */
const fit = ref<number>();
const grid = useTemplateRef<HTMLElement>('grid');
let headObserver: ResizeObserver | undefined;
let heads: Element[] = [];
function measure() {
  stickyTop.value = Math.max(
    0,
    ...heads.map((element) => element.getBoundingClientRect().height),
  );
  const element = grid.value;
  if (!element) return;
  const main = element.closest('main');
  const below = main ? parseFloat(getComputedStyle(main).paddingBottom) : 0;
  const top = element.getBoundingClientRect().top + scrollY;
  fit.value = Math.max(320, Math.floor(innerHeight - top - (below || 16)));
}
onMounted(() => {
  heads = [...document.querySelectorAll('header')].filter((element) =>
    ['fixed', 'sticky'].includes(getComputedStyle(element).position),
  );
  headObserver = new ResizeObserver(measure);
  for (const element of heads) headObserver.observe(element);
  const title = document.querySelector('.chats-title');
  if (title) headObserver.observe(title);
  addEventListener('resize', measure);
  measure();
});
watch([grid, () => Boolean(selected.value)], measure, { flush: 'post' });
onBeforeUnmount(() => {
  removeEventListener('resize', measure);
  headObserver?.disconnect();
});
const sections = useChatSections();
/** Shows the pending approvals: opens their section, and the drawer below the wide layout. */
function openPending() {
  sections.set('pend', true);
  if (matchMedia('(max-width: 1100px)').matches) drawer.value = true;
  void nextTick(() =>
    document.getElementById('ch-pend')?.scrollIntoView({ block: 'start' }),
  );
}
</script>

<template>
  <div
    class="chats"
    :class="{ 'has-room': selected, 'drawer-open': drawer }"
    :style="{
      '--chats-top': stickyTop + 'px',
      ...(fit && { '--chats-fit': fit + 'px' }),
    }"
  >
    <div class="chats-title">
      <h1>{{ t.title }}</h1>
      <span class="small muted">{{ updated }}</span>
    </div>

    <LoadError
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

    <div
      v-else
      ref="grid"
      class="chats-grid"
      :class="{ 'with-side': ready || loading }"
    >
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
              :to="{ path: '/chats', query: chatListQuery(listFilters) }"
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
              {{ t.tabs.tasks
              }}<span class="n">{{
                error ? '—' : (data?.taskCount ?? '')
              }}</span>
            </button>
          </div>

          <div v-if="error" class="chats-error">
            <LoadError
              :error="error"
              :title="t.error.title"
              :message="
                ['network', 'internal', 'unavailable'].includes(error.key)
                  ? t.error.unavailable
                  : undefined
              "
              @retry="retry"
            />
            <p class="empty">{{ t.error.after }}</p>
          </div>

          <template v-else-if="tab === 'messages' && chat">
            <div
              ref="scroller"
              class="chats-scroll"
              :aria-busy="loadingOlder"
              @scroll.passive="onScroll"
            >
              <div v-if="!messages.length" class="chats-empty">
                <MessageSquare :size="40" aria-hidden="true" class="muted" />
                <strong>{{ t.empty.title }}</strong>
                <span>{{ t.empty.body }}</span>
              </div>
              <div v-else class="chats-stream">
                <div class="chats-older" role="status">
                  <span v-if="loadingOlder" class="row">
                    <LoaderCircle
                      :size="13"
                      aria-hidden="true"
                      class="chat-spin"
                    />
                    {{ t.olderLoading }}
                  </span>
                  <template v-else-if="olderFailed">
                    <span class="text-bad">{{ t.olderFailed }}</span>
                    <button type="button" class="chat-btn" @click="loadOlder">
                      {{ m.retry }}
                    </button>
                  </template>
                  <span v-else-if="!older">{{ t.oldest }}</span>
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

          <div v-else-if="tab === 'tasks' && selected" class="chats-scroll">
            <ChatTasksTab :chat="selected" :total="data?.taskCount" />
          </div>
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
