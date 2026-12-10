<script setup lang="ts">
withDefaults(defineProps<{ rows?: number }>(), { rows: 4 });
const { m } = useConsole();
</script>

<template>
  <div class="skeleton-rows" role="status" :aria-label="m.loading">
    <div v-for="n in rows" :key="n" class="skeleton" />
  </div>
</template>
