<script setup lang="ts">
import { CircleAlert } from '@lucide/vue';

import type { ChatWriteFailure } from '../composables/useChatFeedback.ts';

/** The inline result of a failed owner write, next to the control that made it. */
defineProps<{ failure: ChatWriteFailure; title: string }>();
const { m } = useConsole();
const box = ref<HTMLElement>();
// Bring the result into view, such as inside the details drawer on a phone.
onMounted(() => box.value?.scrollIntoView({ block: 'nearest' }));
</script>

<template>
  <div ref="box" class="chat-ferr" role="alert">
    <CircleAlert :size="14" aria-hidden="true" />
    <span class="chat-ferr-text">
      <b>{{ title }}</b>
      <span v-if="failure.explain">{{ failure.explain }}</span>
      <span v-if="failure.detail" class="chat-src"
        >{{ m.chat.write.raw('')
        }}<span class="mono">{{ failure.detail }}</span></span
      >
      <span class="chat-src"
        >{{ m.chat.write.code('')
        }}<code class="chat-code">{{ failure.code }}</code></span
      >
    </span>
  </div>
</template>
