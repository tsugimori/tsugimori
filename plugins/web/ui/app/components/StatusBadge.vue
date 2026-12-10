<script setup lang="ts">
import type { Tone } from '../lib/status.ts';

defineProps<{ text: string; tone: Tone }>();
</script>

<template>
  <span class="badge" :class="`tone-${tone}`">{{ text }}</span>
</template>
