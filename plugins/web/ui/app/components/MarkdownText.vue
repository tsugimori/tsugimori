<script setup lang="ts">
import { renderMarkdown } from '../lib/markdown.ts';

const props = defineProps<{ text: string }>();
const html = computed(() => renderMarkdown(props.text));
</script>

<template>
  <!-- renderMarkdown escapes stored HTML and allows only safe links. -->
  <!-- eslint-disable-next-line vue/no-v-html -->
  <div class="md" v-html="html" />
</template>
