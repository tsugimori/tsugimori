<script setup lang="ts">
import { Check, Copy } from '@lucide/vue';

/** An icon button that copies a value such as an ID. */
const props = defineProps<{ label: string; small?: boolean; text: string }>();
const copied = ref(false);

async function copy() {
  await navigator.clipboard.writeText(props.text);
  copied.value = true;
  setTimeout(() => (copied.value = false), 1500);
}
</script>

<template>
  <button
    type="button"
    class="ib"
    :class="{ small }"
    :aria-label="label"
    :title="label"
    @click.stop.prevent="copy"
  >
    <component
      :is="copied ? Check : Copy"
      :size="small ? 11 : 13"
      aria-hidden="true"
    />
  </button>
</template>
