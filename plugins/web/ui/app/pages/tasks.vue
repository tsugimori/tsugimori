<script setup lang="ts">
import type {
  AdminAgent,
  AdminChat,
  AdminTaskPage,
  AdminTaskSort,
  AdminTaskSummary,
} from '@tsugimori/plugin-sdk';

import {
  Calendar,
  CircleAlert,
  ListFilter,
  MessageSquareOff,
  Search,
  X,
  ZoomOut,
} from '@lucide/vue';

import type { TaskFilters } from '../lib/tasks.ts';

import {
  chatKey,
  chatPath,
  clockSeconds,
  monthDay,
  platformName,
  seconds,
  taskPath,
  taskStatuses,
  taskTone,
} from '../lib/format.ts';
import {
  blankFilters,
  cacheHit,
  dayText,
  filterCount,
  filterKeys,
  fullTokens,
  parseDay,
  taskQuery,
  tokenPair,
} from '../lib/tasks.ts';
import { zoneName } from '../lib/time.ts';

definePageMeta({ shell: 'ops' });
const route = useRoute();
const { locale, m, now, zone } = useConsole();
const phone = useMedia(phoneQuery);
useHead({ title: () => m.value.nav.tasks });

const sorts = ['newest', 'oldest', 'duration'] as const;
function fromQuery(): TaskFilters {
  const filters = blankFilters();
  for (const key of filterKeys) {
    const value = route.query[key];
    if (typeof value === 'string') filters[key] = value;
  }
  return filters;
}
const applied = computed(fromQuery);
const sort = computed<AdminTaskSort>(() => {
  const value = route.query.sort;
  return sorts.includes(value as AdminTaskSort)
    ? (value as AdminTaskSort)
    : 'newest';
});
const draft = ref(fromQuery());
// The date fields take typed days such as 2026/12/10; the URL keeps 2026-12-10.
const days = (filters: TaskFilters) => ({
  from: dayText(filters.from),
  to: dayText(filters.to),
});
const dateText = ref(days(draft.value));
const dateChecked = ref(false);
const badDates = computed(() => ({
  from: dateChecked.value && parseDay(dateText.value.from) === undefined,
  to: dateChecked.value && parseDay(dateText.value.to) === undefined,
}));
watch(applied, (value) => {
  draft.value = { ...value };
  dateText.value = days(value);
  dateChecked.value = false;
});

// Pages follow the API cursor; going back reuses the earlier cursors.
const cursors = ref<(string | null)[]>([null]);
const page = ref(0);
const filterKey = computed(() => JSON.stringify([applied.value, sort.value]));
watch(
  filterKey,
  () => {
    cursors.value = [null];
    page.value = 0;
  },
  { flush: 'sync' },
);
const list = useApi<AdminTaskPage>(() =>
  taskQuery(applied.value, sort.value, zone.value, cursors.value[page.value]),
);
const agents = useApi<AdminAgent[]>(() => '/api/agents');
const chats = useApi<AdminChat[]>(() => '/api/chats');

function navigate(filters: TaskFilters, nextSort = sort.value) {
  sheet.value = false;
  const query: Record<string, string> = {};
  for (const key of filterKeys) if (filters[key]) query[key] = filters[key];
  if (nextSort !== 'newest') query.sort = nextSort;
  return navigateTo({ path: '/tasks', query });
}
function apply() {
  const from = parseDay(dateText.value.from);
  const to = parseDay(dateText.value.to);
  dateChecked.value = true;
  if (from === undefined || to === undefined) return;
  dateChecked.value = false;
  return navigate({ ...draft.value, from, to });
}
function clear() {
  draft.value = blankFilters();
  dateText.value = days(draft.value);
  dateChecked.value = false;
  return navigate(blankFilters());
}
function next() {
  const cursor = list.data.value?.nextCursor;
  if (!cursor) return;
  cursors.value.splice(page.value + 1, Infinity, cursor);
  page.value++;
}

const place = computed(() => zoneName(zone.value, locale.value));
const invalidDates = computed(
  () =>
    !!(applied.value.from && applied.value.to) &&
    applied.value.from > applied.value.to,
);
const updated = computed(() => {
  const at = list.loadedAt.value;
  if (list.error.value)
    return at
      ? m.value.ops.lastUpdated(clockSeconds(at, zone.value), place.value)
      : undefined;
  if (list.pending.value && !list.data.value) return m.value.loading;
  return at
    ? m.value.ops.updated(clockSeconds(at, zone.value), place.value)
    : undefined;
});
const activeCount = computed(() => filterCount(applied.value));
const draftCount = computed(() => filterCount(draft.value));
const sheet = ref(false);

// Filter options keep a value from the URL even when it is not listed.
const agentOptions = computed(() => {
  const ids = (agents.data.value ?? []).map(({ id }) => id);
  return draft.value.agent && !ids.includes(draft.value.agent)
    ? [draft.value.agent, ...ids]
    : ids;
});
const platformOptions = computed(() => {
  const kinds = [
    ...new Set((chats.data.value ?? []).map(({ platform }) => platform)),
  ];
  return draft.value.platform && !kinds.includes(draft.value.platform)
    ? [draft.value.platform, ...kinds]
    : kinds;
});
const chatTitle = (chat: AdminChat) =>
  (chat.title ?? chat.chatId) + (chat.threadId ? ` · ${chat.threadId}` : '');
const chatOptions = computed(() => {
  const options = (chats.data.value ?? []).map((chat) => ({
    value: chatKey(chat),
    label: chatTitle(chat),
  }));
  return draft.value.chat &&
    !options.some(({ value }) => value === draft.value.chat)
    ? [{ value: draft.value.chat, label: draft.value.chat }, ...options]
    : options;
});
const chips = computed(() => {
  const f = applied.value;
  const t = m.value.tasks.chips;
  const chat = chatOptions.value.find(({ value }) => value === f.chat);
  return [
    f.q && t.q(f.q),
    f.status && t.status(m.value.ops.status[f.status] ?? f.status),
    f.agent && t.agent(f.agent),
    f.platform && t.platform(platformName(f.platform)),
    f.chat && t.chat(chat?.label ?? f.chat),
    (f.from || f.to) && t.dates(dayText(f.from) || '…', dayText(f.to) || '…'),
  ].filter(Boolean) as string[];
});

const tip = ref<string>();
const rows = computed(() =>
  (list.data.value?.tasks ?? []).map((task) => row(task)),
);
function row(task: AdminTaskSummary) {
  const t = m.value.tasks;
  const running = task.status === 'running' || task.status === 'sending';
  const queued = task.status === 'queued';
  const start = task.startedAt ?? task.createdAt;
  const elapsed =
    task.durationMs ??
    (now.value && (running || queued)
      ? now.value - (queued ? task.createdAt : start)
      : null);
  const hit = cacheHit(task);
  const pair = tokenPair(task);
  const tokens = fullTokens(task);
  return {
    task,
    // A delivery-unknown note warns; every other error is a failure.
    noteTone: task.status === 'delivery-unknown' ? 'warn' : 'bad',
    label: task.silent
      ? m.value.ops.noReply
      : (m.value.ops.status[task.status] ?? task.status),
    tone: taskTone(task.status, task.silent),
    start: clockSeconds(start, zone.value),
    day: monthDay(start, zone.value),
    duration:
      elapsed === null
        ? '—'
        : queued
          ? t.waiting(seconds(elapsed, locale.value))
          : seconds(elapsed, locale.value) + (running ? '…' : ''),
    durationTone: running
      ? 'text-run'
      : queued
        ? 'muted'
        : elapsed !== null && elapsed >= 120_000
          ? 'text-warn'
          : '',
    text:
      task.purpose === 'review'
        ? t.reviewText
        : (task.triggerText ??
          (task.purpose === 'memory' ? t.memoryText : '—')),
    reason: task.triggerReason
      ? (m.value.ops.trigger[task.triggerReason] ?? task.triggerReason)
      : undefined,
    // Who sent the trigger, and why it triggered.
    source: [
      task.sender,
      task.triggerReason &&
        (m.value.ops.trigger[task.triggerReason] ?? task.triggerReason),
    ]
      .filter(Boolean)
      .join(' · '),
    tokens: pair ?? '—',
    hit: hit === undefined ? '' : t.cacheHit(hit),
    tokenLine: pair
      ? hit === undefined
        ? pair
        : `${pair} · ${t.cacheHit(hit)}`
      : t.noTokens,
    tokenTitle: pair
      ? t.tokenTitle(tokens.input, tokens.output, tokens.cached, tokens.written)
      : t.noModel,
  };
}
const sortLabel = (value: AdminTaskSort) => m.value.tasks.sort[value];
const countText = computed(() =>
  rows.value.length
    ? m.value.tasks.sortedBy(sortLabel(sort.value))
    : m.value.tasks.none,
);
const invalidMessage = computed(() =>
  list.error.value?.key === 'invalidTaskFilter' && invalidDates.value
    ? m.value.tasks.invalidDates(
        dayText(applied.value.to),
        dayText(applied.value.from),
      )
    : list.error.value?.key === 'invalidTaskFilter'
      ? m.value.tasks.invalidFilter
      : undefined,
);
</script>

<template>
  <div class="page-title">
    <h1>{{ m.nav.tasks }}</h1>
    <span v-if="updated" class="muted">{{ updated }}</span>
  </div>

  <form
    v-if="!phone"
    class="pn visible tk-filters"
    :aria-label="m.tasks.filters"
    @submit.prevent="apply"
  >
    <label class="fl tk-q">
      <span class="hd">{{ m.tasks.q }}</span>
      <span class="in"
        ><Search :size="13" aria-hidden="true" /><input
          v-model="draft.q"
          type="search"
          maxlength="500"
          :placeholder="m.tasks.qPlaceholder"
      /></span>
    </label>
    <label class="fl tk-w148">
      <span class="hd">{{ m.tasks.status }}</span>
      <span class="in" :class="{ active: draft.status }"
        ><select v-model="draft.status">
          <option value="">{{ m.ops.all }}</option>
          <option v-for="status in taskStatuses" :key="status" :value="status">
            {{ m.ops.status[status] }}
          </option>
        </select></span
      >
    </label>
    <label class="fl tk-w128">
      <span class="hd">{{ m.tasks.agent }}</span>
      <span class="in"
        ><select v-model="draft.agent">
          <option value="">{{ m.ops.all }}</option>
          <option v-for="item in agentOptions" :key="item" :value="item">
            {{ item }}
          </option>
        </select></span
      >
    </label>
    <label class="fl tk-w112">
      <span class="hd">{{ m.tasks.platform }}</span>
      <span class="in"
        ><select v-model="draft.platform">
          <option value="">{{ m.ops.all }}</option>
          <option v-for="item in platformOptions" :key="item" :value="item">
            {{ platformName(item) }}
          </option>
        </select></span
      >
    </label>
    <label class="fl tk-w172">
      <span class="hd">{{ m.tasks.chat }}</span>
      <span class="in"
        ><select v-model="draft.chat">
          <option value="">{{ m.tasks.allChats }}</option>
          <option
            v-for="item in chatOptions"
            :key="item.value"
            :value="item.value"
          >
            {{ item.label }}
          </option>
        </select></span
      >
    </label>
    <div class="fl">
      <span class="hd">{{ m.tasks.dates(place) }}</span>
      <span class="line tk-gap4">
        <span
          class="in tk-date"
          :class="{ invalid: invalidDates || badDates.from }"
          ><Calendar :size="13" aria-hidden="true" /><input
            v-model="dateText.from"
            inputmode="numeric"
            autocomplete="off"
            :aria-label="m.tasks.from"
            :aria-invalid="invalidDates || badDates.from"
            :placeholder="m.tasks.fromPlaceholder"
        /></span>
        <span class="muted">–</span>
        <span
          class="in tk-date"
          :class="{ invalid: invalidDates || badDates.to }"
          ><Calendar :size="13" aria-hidden="true" /><input
            v-model="dateText.to"
            inputmode="numeric"
            autocomplete="off"
            :aria-label="m.tasks.to"
            :aria-invalid="invalidDates || badDates.to"
            :placeholder="m.tasks.toPlaceholder"
        /></span>
      </span>
    </div>
    <div class="line tk-gap6">
      <button type="submit" class="bt pri">{{ m.tasks.apply }}</button>
      <button type="button" class="bt" @click="clear">
        {{ m.tasks.clear }}
      </button>
    </div>
    <span class="meta tk-active">{{
      activeCount ? m.tasks.active(activeCount) : m.tasks.noFilters
    }}</span>
    <div
      v-if="badDates.from || badDates.to || invalidDates"
      role="alert"
      class="tk-date-error"
    >
      <CircleAlert :size="13" aria-hidden="true" />{{
        badDates.from || badDates.to ? m.tasks.badDate : m.tasks.endBeforeStart
      }}
    </div>
  </form>

  <section v-else class="pn tk-mobile" :aria-label="m.tasks.searchAndFilter">
    <form class="in tall" @submit.prevent="apply">
      <Search :size="15" aria-hidden="true" />
      <input
        v-model="draft.q"
        type="search"
        maxlength="500"
        :aria-label="m.tasks.q"
        :placeholder="m.tasks.qPlaceholder"
      />
    </form>
    <div class="line tk-gap8">
      <button
        type="button"
        class="bt tall tk-half"
        :class="{ active: activeCount }"
        :aria-expanded="sheet"
        @click="sheet = true"
      >
        <ListFilter :size="15" aria-hidden="true" />{{ m.tasks.filters
        }}<span v-if="activeCount" class="tk-count">{{ activeCount }}</span>
      </button>
      <label class="in tall tk-half">
        <span class="tr1 muted tk-sort-label">{{ m.tasks.sortLabel }}</span>
        <select
          :value="sort"
          @change="
            navigate(
              applied,
              ($event.target as HTMLSelectElement).value as AdminTaskSort,
            )
          "
        >
          <option v-for="item in sorts" :key="item" :value="item">
            {{ sortLabel(item) }}
          </option>
        </select>
      </label>
    </div>
  </section>

  <template v-if="list.error.value">
    <LoadError
      :error="list.error.value"
      :message="invalidMessage"
      @retry="list.refresh()"
    />
    <div class="emp tk-after">
      {{ invalidMessage ? m.tasks.afterInvalid : m.tasks.afterError }}
    </div>
  </template>

  <section v-else class="pn visible" aria-labelledby="tk-list">
    <div class="ph">
      <h2 id="tk-list">{{ m.tasks.list }}</h2>
      <span v-if="list.data.value" class="muted">{{ countText }}</span>
      <span class="grow" />
      <div
        v-if="!phone"
        class="segs"
        role="group"
        :aria-label="m.tasks.sortLabel"
      >
        <button
          v-for="item in sorts"
          :key="item"
          type="button"
          :aria-pressed="sort === item"
          @click="navigate(applied, item)"
        >
          {{ sortLabel(item) }}
        </button>
      </div>
    </div>

    <div v-if="!list.data.value" aria-busy="true" :aria-label="m.loading">
      <div v-for="n in 10" :key="n" class="tk-skel">
        <span class="sk tk-s64" /><span class="sk tk-s56" /><span
          class="sk tk-s120"
        /><span class="sk tk-sw" :class="'w' + (n % 5)" /><span
          class="grow"
        /><span class="sk tk-s96" /><span class="sk tk-s80" />
      </div>
    </div>

    <template v-else-if="rows.length">
      <div v-if="!phone" class="scroll-x tk-scroll">
        <div role="table" :aria-label="m.nav.tasks" class="tk-table">
          <div role="row" class="gt-head hd">
            <span role="columnheader">{{ m.tasks.cols.status }}</span>
            <span role="columnheader">{{ m.tasks.cols.start }}</span>
            <span
              role="columnheader"
              class="right"
              :aria-sort="sort === 'duration' ? 'descending' : undefined"
              >{{ m.tasks.cols.duration }}</span
            >
            <span role="columnheader">{{ m.tasks.cols.chat }}</span>
            <span role="columnheader">{{ m.tasks.cols.trigger }}</span>
            <span role="columnheader">{{ m.tasks.cols.agent }}</span>
            <span role="columnheader" class="right">{{
              m.tasks.cols.tools
            }}</span>
            <span role="columnheader">{{ m.tasks.cols.tokens }}</span>
            <span role="columnheader">{{ m.tasks.cols.id }}</span>
          </div>
          <div v-for="r in rows" :key="r.task.id" role="row" class="gt-row rw">
            <span role="cell" class="tk-status">
              <template v-if="r.task.silent">
                <button
                  type="button"
                  class="tg tone-wait tk-silent"
                  :aria-expanded="tip === r.task.id"
                  :title="m.ops.silentReason"
                  @click="tip = tip === r.task.id ? undefined : r.task.id"
                >
                  <MessageSquareOff :size="12" aria-hidden="true" />{{
                    r.label
                  }}
                </button>
                <span v-if="tip === r.task.id" role="tooltip" class="tk-tip">
                  <b>{{ m.ops.silentReason }}</b>
                  <span>{{ m.tasks.silentTip }}</span>
                </span>
              </template>
              <span v-else class="tg" :class="'tone-' + r.tone">{{
                r.label
              }}</span>
            </span>
            <span role="cell" class="cell-col">
              <span class="num">{{ r.start }}</span>
              <span class="sub">{{ r.day }}</span>
            </span>
            <span
              role="cell"
              class="right num nowrap"
              :class="r.durationTone"
              >{{ r.duration }}</span
            >
            <span role="cell" class="cell-col">
              <NuxtLink :to="chatPath(r.task)" class="tr1 label tk-chat">{{
                r.task.chatTitle
              }}</NuxtLink>
              <span class="line tk-gap4"
                ><span class="tg tone-outline tk-pf">{{
                  platformName(r.task.platform)
                }}</span></span
              >
            </span>
            <span role="cell" class="cell-col">
              <span class="line">
                <span v-if="r.task.purpose" class="tg small tone-primary">{{
                  m.tasks[r.task.purpose]
                }}</span>
                <span class="tr1" :title="r.text">{{ r.text }}</span>
              </span>
              <span v-if="r.reason || r.task.sender" class="line sub tk-base">
                <span class="tr1">{{ r.source }}</span>
                <code v-if="r.reason" class="cd">{{
                  r.task.triggerReason
                }}</code>
              </span>
              <span
                v-if="r.task.error"
                class="sub line tk-base tk-note"
                :class="r.noteTone"
                :title="r.task.error"
                ><span class="tr1">{{ r.task.error }}</span
                ><template v-if="r.task.errorCode"
                  ><code class="cd">{{ r.task.errorCode }}</code
                  ><span class="tk-more">{{
                    m.tasks.detailOnly
                  }}</span></template
                ></span
              >
            </span>
            <span role="cell" class="cell-col">
              <b>{{ r.task.agentId ?? '—' }}</b>
              <span class="mono tr1 muted tk-model">{{
                r.task.model ?? '—'
              }}</span>
            </span>
            <span role="cell" class="right num">{{ r.task.toolCount }}</span>
            <span role="cell" class="cell-col" :title="r.tokenTitle">
              <span class="num">{{ r.tokens }}</span>
              <span class="sub">{{ r.hit }}</span>
            </span>
            <span role="cell" class="line tk-gap2">
              <NuxtLink
                :to="taskPath(r.task.id)"
                class="mono nowrap"
                :title="r.task.id"
                >{{ r.task.id.slice(0, 8) }}</NuxtLink
              >
              <CopyIcon
                small
                :label="m.tasks.copyId(r.task.id)"
                :text="r.task.id"
              />
            </span>
          </div>
        </div>
      </div>
      <template v-else>
        <div v-for="r in rows" :key="r.task.id" class="rw tk-card">
          <span class="line">
            <span
              class="tg"
              :class="['tone-' + r.tone, { 'tk-silent-tag': r.task.silent }]"
              >{{ r.label }}</span
            >
            <NuxtLink :to="chatPath(r.task)" class="tr1 tk-chat strong">{{
              r.task.chatTitle
            }}</NuxtLink>
            <span class="tg small tone-outline">{{
              platformName(r.task.platform)
            }}</span>
            <span class="grow" />
            <span class="sub num nowrap">{{ r.start }}</span>
          </span>
          <span class="line">
            <span v-if="r.task.purpose" class="tg small tone-primary">{{
              m.tasks[r.task.purpose]
            }}</span>
            <span class="tr1">{{ r.text }}</span>
          </span>
          <span v-if="r.reason || r.task.sender" class="line sub tk-base">
            <span class="tr1">{{ r.source }}</span>
            <code v-if="r.reason" class="cd">{{ r.task.triggerReason }}</code>
          </span>
          <span
            v-if="r.task.silent || r.task.error"
            class="sub line tk-base tk-note tk-card-note"
            :class="r.task.silent ? 'wait' : r.noteTone"
            ><span class="tr1">{{
              r.task.silent ? m.ops.silentReason : r.task.error
            }}</span
            ><template v-if="!r.task.silent && r.task.errorCode"
              ><code class="cd">{{ r.task.errorCode }}</code
              ><span class="tk-more">{{ m.tasks.detailOnly }}</span></template
            ></span
          >
          <span class="tr1 sub"
            >{{ r.task.agentId ?? '—' }} ·
            <span class="mono tk-model">{{ r.task.model ?? '—' }}</span> ·
            {{ m.tasks.toolsShort(r.task.toolCount) }} ·
            <span :class="r.durationTone">{{ r.duration }}</span></span
          >
          <span class="line sub">
            <span class="tr1">{{ r.tokenLine }}</span>
            <span class="grow" />
            <NuxtLink :to="taskPath(r.task.id)" class="mono nowrap tk-model">{{
              r.task.id.slice(0, 8)
            }}</NuxtLink>
          </span>
        </div>
      </template>
      <div class="line wrap tk-pager">
        <span class="meta">{{ m.tasks.perPage }}</span>
        <span class="grow" />
        <button
          type="button"
          class="bt"
          :class="{ 'tall-phone': phone }"
          :disabled="page === 0"
          @click="page--"
        >
          {{ m.ops.prev }}
        </button>
        <button
          type="button"
          class="bt"
          :class="{ 'tall-phone': phone }"
          :disabled="!list.data.value.nextCursor || list.pending.value"
          @click="next"
        >
          {{ m.ops.next }}
        </button>
      </div>
    </template>

    <div v-else class="emp tk-empty">
      <ZoomOut :size="40" :stroke-width="1.5" aria-hidden="true" />
      <template v-if="activeCount || page">
        <strong>{{ m.tasks.emptyTitle }}</strong>
        <div class="tk-empty-text">{{ m.tasks.emptyBody }}</div>
        <div class="line wrap tk-chips" :aria-label="m.tasks.current">
          <span v-for="chip in chips" :key="chip" class="tg tone-outline">{{
            chip
          }}</span>
        </div>
        <button
          type="button"
          class="bt pri"
          :class="{ 'tall-phone': phone }"
          @click="clear"
        >
          {{ m.ops.clearFilters }}
        </button>
      </template>
      <template v-else>
        <strong>{{ m.tasks.noTasks }}</strong>
        <div class="tk-empty-text">{{ m.ov.recent.none }}</div>
      </template>
    </div>
  </section>

  <div v-if="sheet && phone" class="tk-sheet">
    <button
      type="button"
      class="tk-backdrop"
      :aria-label="m.tasks.closeFilters"
      @click="sheet = false"
    />
    <form
      role="dialog"
      aria-modal="true"
      aria-labelledby="tk-sheet-title"
      class="tk-sheet-panel"
      @submit.prevent="apply"
    >
      <div class="tk-sheet-head">
        <h2 id="tk-sheet-title">{{ m.tasks.filters }}</h2>
        <span v-if="draftCount" class="tg tone-primary">{{
          m.tasks.items(draftCount)
        }}</span>
        <span class="grow" />
        <button
          type="button"
          class="tk-close"
          :aria-label="m.close"
          @click="sheet = false"
        >
          <X :size="20" aria-hidden="true" />
        </button>
      </div>
      <div class="tk-sheet-body">
        <label class="fl">
          <span class="tk-field">{{ m.tasks.q }}</span>
          <span class="in tall"
            ><input
              v-model="draft.q"
              type="search"
              maxlength="500"
              :placeholder="m.tasks.qPlaceholder"
          /></span>
        </label>
        <div class="fl" role="radiogroup" aria-labelledby="tk-st">
          <span id="tk-st" class="tk-field">{{ m.tasks.statusOne }}</span>
          <div class="line wrap tk-gap8 tk-chipset">
            <button
              v-for="status in ['', ...taskStatuses]"
              :key="status"
              type="button"
              class="tk-chip"
              role="radio"
              :aria-checked="draft.status === status"
              @click="draft.status = status"
            >
              {{ status ? m.ops.status[status] : m.ops.all }}
            </button>
          </div>
        </div>
        <div class="tk-grid2">
          <label class="fl">
            <span class="tk-field">{{ m.tasks.agent }}</span>
            <span class="in tall"
              ><select v-model="draft.agent">
                <option value="">{{ m.ops.all }}</option>
                <option v-for="item in agentOptions" :key="item" :value="item">
                  {{ item }}
                </option>
              </select></span
            >
          </label>
          <label class="fl">
            <span class="tk-field">{{ m.tasks.platform }}</span>
            <span class="in tall"
              ><select v-model="draft.platform">
                <option value="">{{ m.ops.all }}</option>
                <option
                  v-for="item in platformOptions"
                  :key="item"
                  :value="item"
                >
                  {{ platformName(item) }}
                </option>
              </select></span
            >
          </label>
        </div>
        <label class="fl">
          <span class="tk-field">{{ m.tasks.chat }}</span>
          <span class="in tall"
            ><select v-model="draft.chat">
              <option value="">{{ m.tasks.allChats }}</option>
              <option
                v-for="item in chatOptions"
                :key="item.value"
                :value="item.value"
              >
                {{ item.label }}
              </option>
            </select></span
          >
        </label>
        <div class="fl">
          <span class="tk-field">{{ m.tasks.dates(place) }}</span>
          <div class="tk-grid2">
            <span
              class="in tall"
              :class="{ invalid: invalidDates || badDates.from }"
              ><Calendar :size="15" aria-hidden="true" /><input
                v-model="dateText.from"
                inputmode="numeric"
                autocomplete="off"
                :aria-label="m.tasks.from"
                :aria-invalid="invalidDates || badDates.from"
                :placeholder="m.tasks.fromPlaceholder"
            /></span>
            <span
              class="in tall"
              :class="{ invalid: invalidDates || badDates.to }"
              ><Calendar :size="15" aria-hidden="true" /><input
                v-model="dateText.to"
                inputmode="numeric"
                autocomplete="off"
                :aria-label="m.tasks.to"
                :aria-invalid="invalidDates || badDates.to"
                :placeholder="m.tasks.toPlaceholder"
            /></span>
          </div>
          <div
            v-if="badDates.from || badDates.to || invalidDates"
            role="alert"
            class="tk-date-error"
          >
            <CircleAlert :size="13" aria-hidden="true" />{{
              badDates.from || badDates.to
                ? m.tasks.badDate
                : m.tasks.endBeforeStart
            }}
          </div>
        </div>
      </div>
      <div class="tk-sheet-foot">
        <button type="button" class="bt tall tk-f1" @click="clear">
          {{ m.tasks.clear }}
        </button>
        <button type="submit" class="bt pri tall tk-f2">
          {{ m.tasks.apply }}
        </button>
      </div>
    </form>
  </div>
</template>

<style scoped>
.tk-filters {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 10px;
  padding: 10px 14px;
}
.tk-q {
  flex: 1 1 220px;
  max-width: 300px;
}
.tk-w148 {
  width: 148px;
}
.tk-w128 {
  width: 128px;
}
.tk-w112 {
  width: 112px;
}
.tk-w172 {
  width: 172px;
}
.tk-date {
  width: 122px;
}
.tk-gap2 {
  gap: 2px;
}
.tk-gap4 {
  gap: 4px;
}
.tk-gap6 {
  gap: 6px;
}
.tk-gap8 {
  gap: 8px;
}
.tk-active {
  line-height: 28px;
}
.tk-date-error {
  display: flex;
  flex-basis: 100%;
  align-items: center;
  gap: 6px;
  color: var(--bad);
  font-size: 12px;
  line-height: 16px;
}
.tk-mobile {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
}
.tk-half {
  flex: 1 1 0;
  font-size: 14px;
}
.tk-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 20px;
  padding: 0 6px;
  box-sizing: border-box;
  border-radius: 10px;
  background: var(--primary);
  color: var(--on-primary);
  font-size: 12px;
  font-weight: 600;
}
.tk-sort-label {
  flex: 0 0 auto;
}
.tk-after {
  padding: 32px 16px;
}
.tk-skel {
  display: flex;
  align-items: center;
  gap: 24px;
  padding: 16px 14px;
  border-top: 1px solid var(--line);
}
.tk-s64 {
  flex: 0 0 64px;
  height: 20px;
}
.tk-s56 {
  flex: 0 0 56px;
}
.tk-s120 {
  flex: 0 0 120px;
}
.tk-s96 {
  flex: 0 0 96px;
}
.tk-s80 {
  flex: 0 0 80px;
}
.tk-sw {
  flex: 0 1 auto;
  width: 38%;
}
.tk-sw.w1 {
  width: 30%;
}
.tk-sw.w2 {
  width: 44%;
}
.tk-sw.w3 {
  width: 26%;
}
.tk-sw.w4 {
  width: 35%;
}
.tk-scroll {
  overflow-y: visible;
}
.tk-table {
  min-width: 1240px;
}
.tk-table :is(.gt-head, .gt-row) {
  grid-template-columns:
    104px 76px 76px minmax(150px, 1fr) minmax(260px, 2.2fr)
    minmax(140px, 1fr) 44px 132px 104px;
}
.tk-status {
  position: relative;
}
.tk-silent,
.tk-silent-tag {
  border: 0;
  font-weight: 600;
  box-shadow: inset 0 0 0 1px var(--wait);
  cursor: pointer;
}
.tk-tip {
  position: absolute;
  top: 26px;
  left: 0;
  z-index: 15;
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: 260px;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--fg);
  color: var(--bg);
  font-size: 12px;
  line-height: 18px;
  box-shadow: var(--shadow-float);
}
.tk-tip span {
  opacity: 0.75;
}
.tk-chat {
  color: var(--fg);
}
.tk-pf {
  height: 16px;
  line-height: 16px;
  font-size: 11px;
}
.tk-base {
  align-items: baseline;
}
.tk-note.bad {
  color: var(--bad);
  font-weight: 500;
}
.tk-note.warn {
  color: var(--warn);
}
.tk-note.wait {
  color: var(--wait);
}
.tk-more {
  color: var(--muted);
  font-size: 11px;
  font-weight: 400;
  white-space: nowrap;
}
.tk-card-note {
  line-height: 18px;
}
.tk-model {
  font-size: 11px;
  line-height: 16px;
}
.nowrap {
  white-space: nowrap;
}
.strong {
  font-weight: 600;
}
.tk-card {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 10px 12px;
}
.tk-pager {
  gap: 8px;
  padding: 8px 14px;
  border-top: 1px solid var(--line);
}
.tk-empty {
  padding: 48px 16px;
}
.tk-empty .bt {
  margin-top: 4px;
}
.tk-empty-text {
  max-width: 440px;
}
.tk-chips {
  justify-content: center;
  gap: 6px;
  max-width: 560px;
}
.tk-sheet {
  position: fixed;
  inset: 0;
  z-index: 50;
}
.tk-backdrop {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  padding: 0;
  border: 0;
  background: var(--scrim);
}
.tk-sheet-panel {
  position: absolute;
  right: 0;
  bottom: 0;
  left: 0;
  display: flex;
  flex-direction: column;
  max-height: 88vh;
  border-radius: 12px 12px 0 0;
  background: var(--card);
  box-shadow: 0 -4px 12px rgb(0 0 0 / 12%);
}
.tk-sheet-head {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 56px;
  flex: 0 0 auto;
  padding: 0 4px 0 16px;
  border-bottom: 1px solid var(--line);
}
.tk-sheet-head h2 {
  font-size: 16px;
  line-height: 24px;
}
.tk-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--fg);
}
.tk-sheet-body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 16px;
  padding: 16px;
  overflow-y: auto;
}
.tk-field {
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
}
.tk-chipset {
  margin-top: 2px;
}
.tk-chip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 44px;
  padding: 0 14px;
  box-sizing: border-box;
  border: 1px solid var(--line2);
  border-radius: 22px;
  background: var(--card);
  color: var(--fg);
  font-size: 14px;
  font-weight: 500;
}
.tk-chip[aria-checked='true'] {
  border-color: var(--primary);
  background: var(--highlight);
  color: var(--primary-text);
  font-weight: 600;
}
.tk-grid2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.tk-sheet-foot {
  display: flex;
  flex: 0 0 auto;
  gap: 8px;
  padding: 12px 16px;
  border-top: 1px solid var(--line);
}
.tk-f1 {
  flex: 1 1 0;
  font-size: 14px;
}
.tk-f2 {
  flex: 2 1 0;
  font-size: 14px;
}
.bt.tall,
.tall-phone {
  height: 44px;
}
.grow {
  flex: 1;
}
</style>
