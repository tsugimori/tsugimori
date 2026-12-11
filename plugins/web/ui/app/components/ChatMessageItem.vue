<script setup lang="ts">
import type { AdminChat, AdminTask, ChatRef } from '@tsugimori/plugin-sdk';

import {
  ChevronDown,
  CircleAlert,
  Code,
  Copy,
  LoaderCircle,
  RotateCcw,
  Send,
  Slash,
  Zap,
} from '@lucide/vue';

import type { ChatWriteFailure } from '../composables/useChatFeedback.ts';
import type { ChatMessage } from '../lib/chat.ts';

import { getJson } from '../lib/api.ts';
import {
  platformName,
  resultLine,
  retriggerConfirm,
  taskHref,
} from '../lib/chat.ts';
import { clock } from '../lib/time.ts';

const props = defineProps<{
  chat: AdminChat;
  message: ChatMessage;
  /** Personal notes of the sender, when known. */
  memory?: readonly string[];
  quote?: {
    /** A quoted bot system message, which the message list does not hold. */
    system?: { description: string; id: string; notSaved?: string };
    text: string;
    who: string;
  };
  replyTask?: AdminTask;
  /** Whether the owner can re-trigger the message; see `retriggerState`. */
  retrigger?: 'done' | 'no' | 'ready' | 'running';
  /** Show what a re-trigger does under this message. */
  retriggerNote?: boolean;
  tasks: readonly AdminTask[];
}>();
const emit = defineEmits<{ pending: [] }>();
const { m, owner, zone } = useConsole();
const feedback = useChatFeedback();
const r = computed(() => m.value.chat.write.retrigger);

/* Re-trigger: the owner runs the message again as its original sender. */
const sending = ref(false);
const retriggerFailure = ref<ChatWriteFailure>();
const lastTask = computed(() =>
  [...props.tasks].sort((a, b) => a.createdAt - b.createdAt).at(-1),
);
const manual = computed(() => props.message.trigger?.reason === 'manual');
const canRetrigger = computed(
  () =>
    owner.value &&
    (props.retrigger === 'ready' ||
      (manual.value && props.retrigger === 'running')),
);
const retriggerBusy = computed(
  () => sending.value || props.retrigger === 'running',
);
const senderName = computed(
  () => props.message.displayName || props.message.userId || '',
);
const line = computed(() => props.chat.platform === 'line');
/** Asks first, stating whose run it is and what may not carry over. */
function askRetrigger() {
  if (retriggerBusy.value) return;
  feedback.ask({
    ...retriggerConfirm(r.value, {
      allowlisted: props.chat.allowlisted,
      line: line.value,
      sender: senderName.value,
    }),
    cancel: m.value.chat.write.cancel,
    run: () => void runRetrigger(),
  });
}
async function runRetrigger() {
  if (retriggerBusy.value) return;
  sending.value = true;
  retriggerFailure.value = undefined;
  const result = await feedback.write('/api/chat/retrigger', {
    adapter: props.message.adapterId ?? props.chat.adapterId,
    chat: props.message.chatId ?? props.chat.chatId,
    seq: props.message.seq,
  });
  sending.value = false;
  if (result.ok) {
    started.value = true;
    feedback.toast(true, r.value.ok, r.value.okSub(senderName.value));
  } else {
    retriggerFailure.value = result.failure;
    feedback.toast(false, r.value.refused, result.failure.reason);
  }
}
/* A re-trigger started here reports its task's failure as a toast too. */
const started = ref(false);
watch(
  () => lastTask.value?.status,
  (status) => {
    if (!started.value || !manual.value || !lastTask.value) return;
    if (status === 'failed') {
      started.value = false;
      feedback.toast(false, r.value.failed, lastTask.value.error ?? undefined);
    } else if (status && !['queued', 'running', 'sending'].includes(status))
      started.value = false;
  },
);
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
/** A decided console card keeps its result line visible while collapsed. */
const result = computed(() => resultLine(props.message));
const memoryOpen = ref(false);
const trigger = computed(() => props.message.trigger);
/** Decisions before the current one, such as the skip a re-trigger answered. */
const earlierTriggers = computed(() =>
  (props.message.triggers ?? []).slice(0, -1),
);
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
    :class="{ 'is-console': message.console }"
    :aria-label="`${name} ${message.recordedAt ? clock(message.recordedAt, zone) : ''}${message.console ? m.chat.write.composer.consoleAria : ''}`"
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
        <span v-if="message.console" class="badge chat-outline chat-mini"
          ><Send :size="11" aria-hidden="true" />{{
            outbound
              ? m.chat.write.composer.consoleReply
              : m.chat.write.composer.consoleCommand(name)
          }}</span
        >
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
        <div v-if="quote.system" class="small muted">
          {{ m.chat.replySystem(quote.system.description) }}
          · <code>{{ quote.system.id }}</code>
          <template v-if="quote.system.notSaved">
            · {{ quote.system.notSaved }}</template
          >
        </div>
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
      <div v-if="long && !expanded && result" class="chat-text">
        {{ result }}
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
      <div
        v-for="(earlier, index) in earlierTriggers"
        :key="index"
        class="chat-msg-tags"
      >
        <span
          class="badge"
          :class="earlier.triggered ? 'tone-primary' : 'tone-neutral'"
        >
          <Zap v-if="earlier.triggered" :size="12" aria-hidden="true" />
          <Slash v-else :size="12" aria-hidden="true" />
          {{ earlier.triggered ? m.chat.triggered : m.chat.skipped }} ·
          {{ m.chat.reason[earlier.reason] ?? earlier.reason }}
        </span>
        <code class="chat-code">{{ earlier.reason }}</code>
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
          <span
            v-if="trigger.ownerAuthorized"
            class="badge tone-warn chat-mini"
            >{{ r.authorized }}</span
          >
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
        <button
          v-if="canRetrigger"
          type="button"
          class="chat-link small"
          :disabled="retriggerBusy"
          :aria-busy="retriggerBusy"
          :title="r.who(senderName)"
          @click="askRetrigger"
        >
          <LoaderCircle
            v-if="retriggerBusy"
            :size="12"
            aria-hidden="true"
            class="chat-spin"
          />
          <RotateCcw v-else :size="12" aria-hidden="true" />
          {{
            retriggerBusy
              ? r.running
              : manual || retriggerFailure
                ? r.again
                : r.button
          }}
        </button>
        <span
          v-if="owner && retrigger === 'done' && trigger"
          class="badge tone-ok chat-mini"
          >{{ r.done(clock(trigger.at, zone)) }}</span
        >
      </div>
      <div
        v-if="canRetrigger && (retriggerNote || retriggerFailure)"
        class="chat-note-box"
      >
        <span>{{ r.who(senderName) }}</span>
        <span
          >{{ r.reason }} <code class="chat-code">manual</code
          ><template v-if="!chat.allowlisted">{{ r.ownerNote }}</template
          >{{ r.end }}</span
        >
        <span v-if="line" class="text-warn">{{ r.line }}</span>
      </div>
      <ChatWriteError
        v-if="retriggerFailure"
        :failure="retriggerFailure"
        :title="retriggerFailure.reason"
      />
      <div
        v-else-if="owner && manual && lastTask?.status === 'failed'"
        class="chat-ferr"
        role="alert"
      >
        <CircleAlert :size="14" aria-hidden="true" />
        <span class="chat-ferr-text">
          <b>{{ r.failed }}</b>
          <span
            >{{ r.failedTask.before
            }}<NuxtLink :to="taskHref(lastTask.id)" class="mono">{{
              lastTask.id
            }}</NuxtLink
            ><template v-if="lastTask.error"
              >{{ r.failedTask.after
              }}<code class="chat-code fg">{{ lastTask.error }}</code></template
            ></span
          >
          <span class="chat-src">{{ r.failedNote }}</span>
        </span>
      </div>
      <div v-if="rawOpen" class="chat-raw">
        <div class="chat-raw-head">
          <span class="chat-raw-title">{{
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
