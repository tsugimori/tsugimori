<script setup lang="ts">
import { SearchX } from '@lucide/vue';

import { navEntries } from '../lib/nav.ts';

definePageMeta({ shell: 'ops' });
const route = useRoute();
const { m } = useConsole();
useHead({ title: () => m.value.notFoundPage.title });
</script>

<template>
  <section class="pn not-found" role="alert">
    <SearchX :size="40" :stroke-width="1.5" aria-hidden="true" />
    <h1>{{ m.notFoundPage.title }}</h1>
    <p class="muted">{{ m.notFoundPage.body }}</p>
    <code class="mono brk">{{ route.fullPath }}</code>
    <div class="line wrap links">
      <NuxtLink
        v-for="(entry, index) in navEntries"
        :key="entry.to"
        :to="entry.to"
        class="bt"
        :class="{ pri: index === 0 }"
        >{{ entry.label(m) }}</NuxtLink
      >
    </div>
  </section>
</template>

<style scoped>
.not-found {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 40px 20px 32px;
  text-align: center;
}
.not-found > svg {
  color: var(--line2);
}
.not-found h1 {
  font-size: 16px;
  line-height: 24px;
}
.not-found p {
  max-width: 520px;
  margin: 0;
}
.links {
  justify-content: center;
  gap: 6px;
}
</style>
