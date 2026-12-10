<script setup lang="ts">
// The server redirects / to /develop; this covers client-side navigation.
onMounted(() => void navigateTo('/develop', { replace: true }));
</script>

<template>
  <div />
</template>
