<script setup lang="ts">
import { ExternalLink } from '@lucide/vue';

defineProps<{ platform: string | null; url: string | null }>();
const { m, platform: name } = useConsole();
</script>

<template>
  <Button
    v-if="url"
    as="a"
    :href="url"
    target="_blank"
    rel="noopener noreferrer"
    size="small"
    severity="secondary"
    outlined
  >
    <ExternalLink :size="14" aria-hidden="true" />
    {{ m.open(name(platform)) }}
  </Button>
</template>
