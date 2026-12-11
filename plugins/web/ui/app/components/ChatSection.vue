<script setup lang="ts">
import { ChevronDown } from '@lucide/vue';

import type { ChatSectionId } from '../lib/chat-sections.ts';

/**
 * One card of the chat details column. Its whole title row opens and closes
 * it like the recently decided toggle; the choice is kept in this browser for
 * every chat (#133). The `badge` slot follows the title, such as a count, and
 * `aside` sits after the toggle.
 */
const props = defineProps<{ section: ChatSectionId; title: string }>();
const { open, toggle } = useChatSections();
const isOpen = computed(() => open.value[props.section]);
</script>

<template>
  <section
    :id="'ch-' + section"
    class="card chat-sec"
    :class="{ 'is-shut': !isOpen }"
    :aria-labelledby="'ch-' + section + '-h'"
  >
    <div class="chat-sec-head">
      <h2 :id="'ch-' + section + '-h'" class="chat-sec-h">
        <button
          type="button"
          class="chat-xp"
          :aria-expanded="isOpen"
          :aria-controls="'ch-' + section + '-body'"
          @click="toggle(section)"
        >
          <span class="chat-sec-title">{{ title }}</span>
          <slot name="badge" />
          <span class="grow" />
          <ChevronDown
            :size="12"
            aria-hidden="true"
            :class="{ 'chat-rot': isOpen }"
          />
        </button>
      </h2>
      <slot name="aside" />
    </div>
    <div v-show="isOpen" :id="'ch-' + section + '-body'" class="chat-sec-body">
      <slot />
    </div>
  </section>
</template>
