<script setup lang="ts">
import type { AdminChat, AdminTask, ChatRef } from '@tsugimori/plugin-sdk';

import { ChevronDown, Code, Copy, Slash, Zap } from '@lucide/vue';

import type { ChatMessage } from '../lib/chat.ts';

import { getJson } from '../lib/api.ts';
import { platformName, taskHref } from '../lib/chat.ts';
import { clock } from '../lib/time.ts';

const props = defineProps<{
  chat: AdminChat;
  message: ChatMessage;
  /** Personal notes of the sender, when known. */
  memory?: readonly string[];
  quote?: { text: string; who: string };
  replyTask?: AdminTask;
  tasks: readonly AdminTask[];
}>();
const emit = defineEmits<{ pending: [] }>();
const { m, zone } = useConsole();
const outbound = computed(() => props.message.direction === 'outbound');
const name = computed(
  () =>
    (outbound.value
      ? props.chat.route.agentId
      : props.message.displayName || props.message.userId) || m.value.chat.bot,
);
/** One of the design's tones per person, stable for the sender. */
const tone = computed(() => {
  if (outbound.value) return 'bot';
  const tones = ['ok', 'run', 'wait', 'warn', 'neutral'];
  let hash = 0;
  for (const char of props.message.userId ?? '') hash += char.charCodeAt(0);
  return tones[hash % tones.length];
});
const lines = computed(() => props.message.text.split('\n').length);
const long = computed(() => lines.value > 3);
const expanded = ref(false);
const memoryOpen = ref(false);
const trigger = computed(() => props.message.trigger);
const rawOpen = ref(false);
const raw = shallowRef<{ error?: string; text?: string }>();

function copyRaw() {
  if (raw.value?.text) void navigator.clipboard.writeText(raw.value.text);
}

async function toggleRaw() {
  rawOpen.value = !rawOpen.value;
  if (!rawOpen.value || raw.value?.text) return;
  const ref: ChatRef = {
    adapterId: props.message.adapterId ?? props.chat.adapterId,
    chatId: props.message.chatId ?? props.chat.chatId,
  };
  try {
    const value = await getJson<unknown>(
      '/api/message-raw?' +
        new URLSearchParams({
          adapter: ref.adapterId,
          chat: ref.chatId,
          seq: String(props.message.seq),
        }),
    );
    raw.value =
      value === null
        ? { error: m.value.chat.rawNone }
        : { text: JSON.stringify(value, null, 2) };
  } catch {
    raw.value = { error: m.value.chat.rawNone };
  }
}
</script>

<template>
  <article
    :id="`msg-${message.seq}`"
    class="chat-msg"
    :aria-label="`${name} ${message.recordedAt ? clock(message.recordedAt, zone) : ''}`"
  >
    <span class="chat-avatar" :class="`av-${tone}`" aria-hidden="true">{{
      [...name][0]
    }}</span>
    <div class="chat-msg-body">
      <div class="chat-msg-by">
        <b v-if="outbound || !memory">{{ name }}</b>
        <button
          v-else
          type="button"
          class="chat-link chat-name"
          :aria-expanded="memoryOpen"
          :aria-label="m.chat.memory.open(name)"
          @click="memoryOpen = !memoryOpen"
        >
          {{ name }}
          <ChevronDown
            :size="12"
            aria-hidden="true"
            :class="{ 'chat-rot': memoryOpen }"
          />
        </button>
        <span v-if="outbound" class="badge tone-primary chat-mini">{{
          m.chat.bot
        }}</span>
        <time v-if="message.recordedAt" class="small muted">{{
          clock(message.recordedAt, zone)
        }}</time>
      </div>
      <div v-if="memoryOpen && memory" class="chat-pop">
        <span class="row"
          ><b>{{ m.chat.memory.title(name) }}</b
          ><span class="small muted">{{
            m.chat.memory.count(memory.length)
          }}</span></span
        >
        <ul v-if="memory.length" class="chat-notes">
          <li v-for="(note, index) in memory" :key="index">{{ note }}</li>
        </ul>
        <span v-else class="small muted">{{ m.chat.memory.none }}</span>
      </div>
      <div v-if="quote" class="chat-quote">
        {{ m.chat.reply(quote.who, quote.text) }}
      </div>
      <div
        class="chat-text"
        :class="{
          'chat-clamp': long && !expanded,
          'chat-deleted': message.deleted,
        }"
      >
        {{ message.deleted ? m.chat.deleted : message.text || m.chat.noText }}
      </div>
      <div v-if="long && !message.deleted">
        <button
          type="button"
          class="chat-link small"
          :aria-expanded="expanded"
          @click="expanded = !expanded"
        >
          {{ expanded ? m.chat.collapse : m.chat.expand(lines) }}
        </button>
      </div>
      <div class="chat-msg-tags">
        <template v-if="trigger">
          <span
            class="badge"
            :class="trigger.triggered ? 'tone-primary' : 'tone-neutral'"
          >
            <Zap v-if="trigger.triggered" :size="12" aria-hidden="true" />
            <Slash v-else :size="12" aria-hidden="true" />
            {{ trigger.triggered ? m.chat.triggered : m.chat.skipped }} ·
            {{ m.chat.reason[trigger.reason] ?? trigger.reason }}
          </span>
          <code class="chat-code">{{ trigger.reason }}</code>
        </template>
        <span v-if="replyTask" class="small muted"
          >{{ m.chat.replyFrom }}
          <NuxtLink :to="taskHref(replyTask.id)" class="mono">{{
            replyTask.id
          }}</NuxtLink></span
        >
        <button
          type="button"
          class="chat-link small muted"
          :aria-expanded="rawOpen"
          @click="toggleRaw"
        >
          <Code :size="12" aria-hidden="true" />
          {{ rawOpen ? m.chat.rawClose : m.chat.raw }}
        </button>
      </div>
      <div v-if="rawOpen" class="chat-raw">
        <div class="chat-raw-head">
          <span class="small muted">{{
            m.chat.rawTitle(platformName(chat.platform))
          }}</span>
          <span class="grow" />
          <button
            v-if="raw?.text"
            type="button"
            class="chat-icon"
            :aria-label="m.chat.rawCopy"
            :title="m.chat.rawCopy"
            @click="copyRaw"
          >
            <Copy :size="13" aria-hidden="true" />
          </button>
        </div>
        <pre v-if="raw?.text">{{ raw.text }}</pre>
        <p v-else-if="raw?.error" class="small muted chat-raw-note">
          {{ raw.error }}
        </p>
        <LoadingRows v-else :rows="2" />
      </div>
      <ChatTaskCard
        v-for="task in tasks"
        :key="task.id"
        :task="task"
        @pending="emit('pending')"
      />
    </div>
  </article>
</template>
