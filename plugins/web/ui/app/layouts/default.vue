<script setup lang="ts">
import type { DevelopRunner } from '@tsugimori/plugin-sdk';

import { ChevronDown, Menu, X } from '@lucide/vue';

import type { NavEntry, NavGroup } from '../lib/nav.ts';

import { navEntries, navEntry } from '../lib/nav.ts';
import { clock, dateTime, zoneName } from '../lib/time.ts';

declare global {
  interface Window {
    tsugimoriTheme?: { preference: string; set(value: string): void };
  }
}

const route = useRoute();
const { connection, locale, m, now, workspace, zone } = useConsole();
const runners = useApi<DevelopRunner[]>(() => '/api/runners');
const theme = ref('system');
const day = 86_400_000;

/** Days left on a runner's login, shown once a week or less remains. */
function loginDays({ loginExpiresAt }: DevelopRunner) {
  if (loginExpiresAt === null || !now.value) return undefined;
  const left = loginExpiresAt - now.value;
  return left <= 7 * day ? Math.max(0, Math.ceil(left / day)) : undefined;
}

/**
 * Jobs waiting for quota on a runner. The runner API adds the count later;
 * until then nothing shows.
 */
function waitingQuota(runner: DevelopRunner) {
  const count = (runner as DevelopRunner & { waitingQuota?: number })
    .waitingQuota;
  return typeof count === 'number' && count > 0 ? count : 0;
}

function runnerTitle(runner: DevelopRunner) {
  return [
    runner.connected && runner.max !== null
      ? m.value.runner.title(
          runner.id,
          runner.max - (runner.used ?? 0),
          runner.max,
        )
      : undefined,
    runner.loginExpiresAt !== null
      ? m.value.runner.loginTitle(
          dateTime(runner.loginExpiresAt, zone.value),
          !!now.value && runner.loginExpiresAt <= now.value,
        )
      : undefined,
  ]
    .filter(Boolean)
    .join('\n');
}

const current = computed(() => navEntry(route.path));
const badge = (entry: NavEntry) =>
  entry.badge ? (workspace.value[entry.badge] ?? 0) : 0;
const pending = computed(() =>
  navEntries.reduce((sum, entry) => sum + badge(entry), 0),
);
const groups = computed(() =>
  (['ops', 'dev'] as const).map((id) => {
    const entries = navEntries.filter(({ group }) => group === id);
    return {
      id,
      label: m.value.nav.groups[id],
      entries,
      badge: entries.reduce((sum, entry) => sum + badge(entry), 0),
    };
  }),
);
const devCurrent = computed(() =>
  current.value?.group === 'dev' ? current.value : undefined,
);

// Narrow desktop: the development group opens as a menu.
const devMenu = ref(false);
// Phone: a drawer with the two groups, the current one open.
const drawer = ref(false);
const openGroups = ref(new Set<NavGroup>());
function toggleDrawer() {
  if (!drawer.value)
    openGroups.value = new Set([current.value?.group ?? 'ops']);
  drawer.value = !drawer.value;
}
function toggleGroup(id: NavGroup) {
  const next = new Set(openGroups.value);
  if (!next.delete(id)) next.add(id);
  openGroups.value = next;
}
watch(
  () => route.fullPath,
  () => {
    drawer.value = false;
    devMenu.value = false;
  },
);
function onDocumentClick(event: MouseEvent) {
  if (devMenu.value && !(event.target as Element).closest('.shell-dropdown'))
    devMenu.value = false;
}
function onKey(event: KeyboardEvent) {
  if (event.key !== 'Escape') return;
  drawer.value = false;
  devMenu.value = false;
}

const themes = computed(() => [
  { value: 'light', label: m.value.theme.light },
  { value: 'dark', label: m.value.theme.dark },
  { value: 'system', label: m.value.theme.system },
]);

onMounted(() => {
  startConsole();
  theme.value = window.tsugimoriTheme?.preference ?? 'system';
  document.addEventListener('click', onDocumentClick);
  document.addEventListener('keydown', onKey);
});
onBeforeUnmount(() => {
  document.removeEventListener('click', onDocumentClick);
  document.removeEventListener('keydown', onKey);
});
watch(theme, (value) => window.tsugimoriTheme?.set(value));
useHead({
  htmlAttrs: { lang: locale },
  titleTemplate: (title) =>
    title ? `${title} · ${m.value.brand}` : m.value.brand,
});
</script>

<template>
  <header class="shell-head">
    <NuxtLink to="/overview" class="shell-brand">
      <span class="shell-mark" aria-hidden="true">✿</span>
      <span>{{ workspace.name || m.brand }}</span>
      <small v-if="workspace.name">{{ m.brand }}</small>
    </NuxtLink>
    <nav class="shell-nav" :aria-label="m.nav.label">
      <template v-for="(group, index) in groups" :key="group.id">
        <span v-if="index" class="shell-divider" aria-hidden="true" />
        <div
          class="shell-group"
          :class="{ 'shell-collapsible': group.id === 'dev' }"
        >
          <span class="shell-group-label">{{ group.label }}</span>
          <NuxtLink
            v-for="entry in group.entries"
            :key="entry.to"
            :to="entry.to"
            class="shell-link"
            :aria-current="current === entry ? 'page' : undefined"
            >{{ entry.label(m)
            }}<span
              v-if="badge(entry)"
              class="shell-badge"
              :aria-label="m.nav.pendingAria(badge(entry))"
              >{{ badge(entry) }}</span
            ></NuxtLink
          >
        </div>
        <div v-if="group.id === 'dev'" class="shell-dropdown">
          <button
            type="button"
            class="shell-link"
            :aria-current="devCurrent ? 'page' : undefined"
            :aria-expanded="devMenu"
            aria-haspopup="menu"
            @click="devMenu = !devMenu"
          >
            {{
              devCurrent
                ? m.nav.groupCurrent(group.label, devCurrent.label(m))
                : group.label
            }}<ChevronDown :size="12" aria-hidden="true" />
          </button>
          <div
            v-if="devMenu"
            role="menu"
            class="shell-menu"
            :aria-label="group.label"
          >
            <NuxtLink
              v-for="entry in group.entries"
              :key="entry.to"
              :to="entry.to"
              role="menuitem"
              :aria-current="current === entry ? 'page' : undefined"
              >{{ entry.label(m) }}</NuxtLink
            >
          </div>
        </div>
      </template>
    </nav>
    <div class="shell-runners" :aria-label="m.nav.runners">
      <span
        v-for="runner in runners.data.value ?? []"
        :key="runner.id"
        class="shell-runner"
        :class="{
          offline: !runner.connected,
          waiting: runner.connected && waitingQuota(runner),
        }"
        :title="runnerTitle(runner) || undefined"
      >
        <span class="shell-dot" aria-hidden="true" />
        <span>
          {{ runner.id }}
          <template v-if="!runner.connected">{{ m.runner.offline }}</template>
          <template v-else-if="waitingQuota(runner)"
            >· {{ m.runner.waitingQuota(waitingQuota(runner)) }}</template
          ><template v-else-if="runner.max !== null">{{
            m.runner.free(runner.max - (runner.used ?? 0), runner.max)
          }}</template>
          <span v-if="loginDays(runner) !== undefined" class="text-warn">{{
            m.runner.login(loginDays(runner)!)
          }}</span>
        </span>
      </span>
    </div>
    <span class="shell-spacer" />
    <span class="shell-live" :class="connection" role="status">
      <span class="shell-dot" aria-hidden="true" />{{
        m.nav.connection[connection]
      }}
    </span>
    <span v-if="now" class="shell-clock" :title="workspace.timezone">
      {{ zoneName(zone, locale) }} <time>{{ clock(now, zone) }}</time>
    </span>
    <div class="shell-theme" role="group" :aria-label="m.theme.label">
      <button
        v-for="item in themes"
        :key="item.value"
        type="button"
        :aria-pressed="theme === item.value"
        @click="theme = item.value"
      >
        {{ item.label }}
      </button>
    </div>
  </header>

  <header class="shell-bar">
    <button
      type="button"
      class="shell-burger"
      :aria-expanded="drawer"
      :aria-label="
        drawer
          ? m.nav.closeMenu
          : pending
            ? m.nav.openMenuPending(pending)
            : m.nav.openMenu
      "
      @click="toggleDrawer"
    >
      <X v-if="drawer" :size="20" aria-hidden="true" />
      <Menu v-else :size="20" aria-hidden="true" />
      <span
        v-if="!drawer && pending"
        class="shell-burger-badge"
        aria-hidden="true"
        >{{ pending }}</span
      >
    </button>
    <span class="shell-brand">
      <span class="shell-mark" aria-hidden="true">✿</span>
      <span>{{ workspace.name || m.brand }}</span>
      <small v-if="workspace.name">{{ m.brand }}</small>
      <template v-if="current"
        ><span class="muted" aria-hidden="true">·</span
        ><span class="shell-current">{{ current.label(m) }}</span></template
      >
    </span>
    <span class="shell-spacer" />
    <span
      class="shell-live compact"
      :class="connection"
      role="status"
      :title="m.nav.connection[connection]"
      :aria-label="m.nav.connection[connection]"
      ><span class="shell-dot" aria-hidden="true"
    /></span>
    <span v-if="now" class="shell-clock" :title="workspace.timezone">
      {{ zoneName(zone, locale) }} <time>{{ clock(now, zone) }}</time>
    </span>
  </header>
  <div v-if="drawer" class="shell-drawer">
    <button
      type="button"
      class="shell-backdrop"
      :aria-label="m.nav.closeMenu"
      @click="drawer = false"
    />
    <nav class="shell-panel" :aria-label="m.nav.label">
      <div v-for="group in groups" :key="group.id" class="shell-drawer-group">
        <button
          type="button"
          class="shell-group-toggle"
          :aria-expanded="openGroups.has(group.id)"
          @click="toggleGroup(group.id)"
        >
          <span>{{ group.label }}</span>
          <span
            v-if="!openGroups.has(group.id) && group.badge"
            class="shell-badge"
            >{{ m.nav.pendingShort(group.badge) }}</span
          >
          <span class="shell-spacer" />
          <ChevronDown
            :size="16"
            aria-hidden="true"
            :class="{ flipped: openGroups.has(group.id) }"
          />
        </button>
        <div v-if="openGroups.has(group.id)" class="shell-drawer-list">
          <NuxtLink
            v-for="entry in group.entries"
            :key="entry.to"
            :to="entry.to"
            class="shell-drawer-link"
            :aria-current="current === entry ? 'page' : undefined"
            >{{ entry.label(m) }}<span class="shell-spacer" /><span
              v-if="badge(entry)"
              class="shell-badge"
              :aria-label="m.nav.pendingAria(badge(entry))"
              >{{ badge(entry) }}</span
            ></NuxtLink
          >
        </div>
      </div>
      <div class="shell-drawer-foot">
        <span class="shell-drawer-title">{{ m.nav.runnerTitle }}</span>
        <span
          v-for="runner in runners.data.value ?? []"
          :key="runner.id"
          class="shell-runner"
          :class="{
            offline: !runner.connected,
            waiting: runner.connected && waitingQuota(runner),
          }"
        >
          <span class="shell-dot" aria-hidden="true" />
          <span>
            {{ runner.id }}
            <template v-if="!runner.connected">{{ m.runner.offline }}</template>
            <template v-else-if="waitingQuota(runner)"
              >· {{ m.runner.waitingQuota(waitingQuota(runner)) }}</template
            ><template v-else-if="runner.max !== null">{{
              m.runner.free(runner.max - (runner.used ?? 0), runner.max)
            }}</template>
            <span v-if="loginDays(runner) !== undefined" class="text-warn">{{
              m.runner.login(loginDays(runner)!)
            }}</span>
          </span>
        </span>
        <span v-if="runners.data.value?.length === 0" class="muted">{{
          m.runner.none
        }}</span>
        <span class="shell-drawer-title">{{ m.theme.label }}</span>
        <div class="shell-theme wide" role="group" :aria-label="m.theme.label">
          <button
            v-for="item in themes"
            :key="item.value"
            type="button"
            :aria-pressed="theme === item.value"
            @click="theme = item.value"
          >
            {{ item.label }}
          </button>
        </div>
      </div>
    </nav>
  </div>
  <main :class="route.meta.shell === 'ops' ? 'ops-page' : 'page'">
    <slot />
  </main>
</template>
