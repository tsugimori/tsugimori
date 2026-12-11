<script setup lang="ts">
import { Check, X } from '@lucide/vue';

/**
 * The chat page's toasts and its confirm dialog. On a phone the toast sits
 * at the bottom of the screen and the dialog is a bottom sheet, so both stay
 * in view wherever the page or the details drawer is scrolled.
 */
const { m } = useConsole();
const feedback = useChatFeedback();
const okButton = ref<HTMLButtonElement>();
let opener: Element | null = null;

watch(
  () => feedback.confirm.value,
  async (value) => {
    if (value) {
      opener = document.activeElement;
      await nextTick();
      okButton.value?.focus();
    } else if (opener instanceof HTMLElement) {
      opener.focus();
      opener = null;
    }
  },
);

function accept() {
  const value = feedback.confirm.value;
  feedback.close();
  value?.run();
}

function onKey(event: KeyboardEvent) {
  if (event.key === 'Escape' && feedback.confirm.value) feedback.close();
}
onMounted(() => document.addEventListener('keydown', onKey));
onBeforeUnmount(() => document.removeEventListener('keydown', onKey));
</script>

<template>
  <div class="chat-toasts" aria-live="polite">
    <div
      v-for="toast in feedback.toasts.value"
      :key="toast.id"
      class="chat-toast"
      role="status"
    >
      <span
        class="chat-toast-icon"
        :class="toast.ok ? 'is-ok' : 'is-bad'"
        aria-hidden="true"
      >
        <Check v-if="toast.ok" :size="12" :stroke-width="3" />
        <b v-else>!</b>
      </span>
      <span class="grow chat-toast-text">
        <b>{{ toast.title }}</b>
        <span v-if="toast.sub" class="small muted">{{ toast.sub }}</span>
      </span>
      <button
        type="button"
        class="chat-icon"
        :aria-label="m.chat.write.close"
        @click="feedback.dismiss(toast.id)"
      >
        <X :size="14" aria-hidden="true" />
      </button>
    </div>
  </div>
  <div v-if="feedback.confirm.value" class="chat-modal">
    <button
      type="button"
      class="chat-modal-scrim"
      :aria-label="feedback.confirm.value.cancel"
      @click="feedback.close()"
    />
    <div
      class="chat-modal-box"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="chat-modal-h"
      aria-describedby="chat-modal-b"
    >
      <h2 id="chat-modal-h">{{ feedback.confirm.value.title }}</h2>
      <div id="chat-modal-b" class="chat-modal-body">
        <p
          v-for="(line, index) in feedback.confirm.value.body"
          :key="index"
          :class="{ muted: line.muted }"
        >
          {{ line.text }}
        </p>
      </div>
      <div class="chat-modal-actions">
        <button type="button" class="chat-btn" @click="feedback.close()">
          {{ feedback.confirm.value.cancel }}
        </button>
        <button
          ref="okButton"
          type="button"
          class="chat-btn"
          :class="feedback.confirm.value.primary ? 'primary' : 'danger-solid'"
          @click="accept"
        >
          {{ feedback.confirm.value.ok }}
        </button>
      </div>
    </div>
  </div>
</template>
