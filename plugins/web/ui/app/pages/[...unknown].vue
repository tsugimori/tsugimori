<script setup lang="ts">
const { m } = useConsole();
useHead({ title: () => m.value.notFoundPage.title });
</script>

<template>
  <div class="card">
    <div class="empty">
      <strong>{{ m.notFoundPage.title }}</strong>
      <p>{{ m.notFoundPage.body }}</p>
      <div class="actions">
        <NuxtLink to="/develop">{{ m.notFoundPage.back }}</NuxtLink>
      </div>
    </div>
  </div>
</template>
