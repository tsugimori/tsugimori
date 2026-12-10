<script setup lang="ts">
// The server redirects / to /overview; this covers client-side navigation.
onMounted(() => void navigateTo('/overview', { replace: true }));
</script>

<template>
  <div />
</template>
