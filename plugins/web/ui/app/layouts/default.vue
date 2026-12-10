<script setup lang="ts">
import type { DevelopRunner } from '@tsugimori/plugin-sdk';

import { Monitor, Moon, Sun } from '@lucide/vue';

import { clock, zoneName } from '../lib/time.ts';

declare global {
  interface Window {
    tsugimoriTheme?: { preference: string; set(value: string): void };
  }
}

const route = useRoute();
const { locale, m, now, workspace, zone } = useConsole();
const runners = useApi<DevelopRunner[]>(() => '/api/runners');
const theme = ref('system');

/** Pages in the top navigation; later pages add themselves here. */
const nav = computed(() => [{ to: '/develop', label: m.value.nav.develop }]);
const active = (to: string) =>
  route.path === to || route.path.startsWith(to + '/');
const themes = computed(() => [
  { value: 'light', label: m.value.theme.light, icon: Sun },
  { value: 'dark', label: m.value.theme.dark, icon: Moon },
  { value: 'system', label: m.value.theme.system, icon: Monitor },
]);

onMounted(() => {
  startConsole();
  theme.value = window.tsugimoriTheme?.preference ?? 'system';
});
watch(theme, (value) => window.tsugimoriTheme?.set(value));
useHead({
  htmlAttrs: { lang: locale },
  titleTemplate: (title) =>
    title ? `${title} · ${m.value.brand}` : m.value.brand,
});
</script>

<template>
  <header class="topbar">
    <div class="topbar-inner">
      <NuxtLink to="/develop" class="brand">
        <span class="brand-mark" aria-hidden="true">✿</span>
        <span>{{ workspace.name || m.brand }}</span>
        <small v-if="workspace.name">{{ m.brand }}</small>
      </NuxtLink>
      <nav class="nav" :aria-label="m.nav.label">
        <NuxtLink
          v-for="item in nav"
          :key="item.to"
          :to="item.to"
          :aria-current="active(item.to) ? 'page' : undefined"
          >{{ item.label }}</NuxtLink
        >
      </nav>
      <div class="header-tools">
        <div class="runner-pills">
          <span
            v-for="runner in runners.data.value ?? []"
            :key="runner.id"
            class="pill"
            :class="{ offline: !runner.connected }"
            :title="
              runner.connected && runner.max !== null
                ? m.runner.title(
                    runner.id,
                    runner.max - (runner.used ?? 0),
                    runner.max,
                  )
                : undefined
            "
          >
            <span class="dot" aria-hidden="true" />
            <span class="mono">{{ runner.id }}</span>
            <span v-if="!runner.connected">{{ m.runner.offline }}</span>
            <span v-else-if="runner.max !== null" class="mono">{{
              m.runner.slots(runner.max - (runner.used ?? 0), runner.max)
            }}</span>
          </span>
        </div>
        <span v-if="now" class="clock" :title="workspace.timezone">
          {{ zoneName(zone, locale) }} <strong>{{ clock(now, zone) }}</strong>
        </span>
        <div class="theme-switch" role="group" :aria-label="m.theme.label">
          <button
            v-for="item in themes"
            :key="item.value"
            type="button"
            :aria-pressed="theme === item.value"
            :title="item.label"
            :aria-label="item.label"
            @click="theme = item.value"
          >
            <component :is="item.icon" :size="14" aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  </header>
  <main class="page"><slot /></main>
</template>
