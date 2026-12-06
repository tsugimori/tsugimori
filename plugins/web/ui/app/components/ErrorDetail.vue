<script setup lang="ts">
/** Shows a full redacted error, with its cause chain and stack, behind a toggle. */
defineProps<{ detail: string }>();
const { t } = useConsole();
</script>

<template>
  <details class="error-detail">
    <summary class="section-link">{{ t('Full error', '完整錯誤') }}</summary>
    <pre class="code-block">{{ detail }}</pre>
  </details>
</template>
