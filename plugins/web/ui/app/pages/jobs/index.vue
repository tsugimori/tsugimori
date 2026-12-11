<script setup lang="ts">
import type {
  DevelopJobList,
  DevelopJobListItem,
  DevelopJobRange,
  JobStatus,
} from '@tsugimori/plugin-sdk';

import { Play, Search } from '@lucide/vue';

import { jobReason, runnerJobTone } from '../../lib/jobs.ts';
import {
  activeJobStatuses,
  shortJobId,
  shortSha,
  staleProgressMs,
} from '../../lib/status.ts';
import { ago, clock, duration, sameDay, shortTime } from '../../lib/time.ts';

type StatusFilter = JobStatus | 'failures' | null;

const ranges: DevelopJobRange[] = ['1d', '7d', '30d', 'all'];
const statusChoices: (JobStatus | 'failures')[] = [
  'waiting_input',
  'running',
  'waiting_quota',
  'queued',
  'failures',
  'failed',
  'interrupted',
  'timed_out',
  'done',
  'cancelled',
];

const route = useRoute();
const router = useRouter();
const { locale, m, now, zone } = useConsole();
useHead({ title: () => m.value.jobs.title });

const param = (key: string) => {
  const value = route.query[key];
  return typeof value === 'string' && value ? value : null;
};
/** Filters live in the URL, so a filtered list can be linked to. */
function setParam(key: string, value: string | number | null) {
  const query = { ...route.query };
  if (value === null || value === '') delete query[key];
  else query[key] = String(value);
  void router.replace({ query });
}
const filterModel = <T extends string | number | null>(
  key: string,
  read: (text: string | null) => T,
) =>
  computed<T>({
    get: () => read(param(key)),
    set: (value) => setParam(key, value),
  });
const status = filterModel<StatusFilter>(
  'status',
  (text) => text as StatusFilter,
);
const runner = filterModel<string | null>('runner', (text) => text);
const ticket = filterModel<string | null>('ticket', (text) => text);
const project = filterModel<string | null>('project', (text) => text);
const range = filterModel<DevelopJobRange>('range', (text) =>
  (ranges as string[]).includes(text ?? '') ? (text as DevelopJobRange) : '7d',
);
const search = ref(param('q') ?? '');
let searchTimer: ReturnType<typeof setTimeout> | undefined;
watch(search, (value) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => setParam('q', value.trim()), 300);
});

const path = computed(() => {
  const query = new URLSearchParams();
  for (const key of ['status', 'runner', 'ticket', 'project', 'q', 'range']) {
    const value = param(key);
    if (value) query.set(key, value);
  }
  const text = query.toString();
  return '/api/jobs' + (text ? `?${text}` : '');
});
const list = useApi<DevelopJobList>(() => path.value);
const data = computed(() => list.data.value);
const jobs = computed(() => data.value?.jobs ?? []);

const all = computed(() => m.value.jobs.all);
const statusOptions = computed(() => [
  { value: null, label: all.value },
  ...statusChoices.map((value) => ({
    value,
    label:
      value === 'failures' ? m.value.jobs.failures : m.value.jobStatus[value],
  })),
]);
const runnerOptions = computed(() => [
  { value: null, label: all.value },
  ...(data.value?.options.runners ?? []).map((value) => ({
    value,
    label: value,
  })),
]);
const ticketOptions = computed(() => [
  { value: null, label: all.value },
  {
    value: 'none',
    label: m.value.jobs.noTicket,
    count: data.value?.options.unticketed ?? 0,
  },
  ...(data.value?.options.tickets ?? []).map((item, index) => ({
    value: String(item.id),
    code: `#${item.id}`,
    label: item.title,
    separated: index === 0,
  })),
]);
const projectOptions = computed(() => [
  { value: null, label: all.value },
  ...(data.value?.options.projects ?? []).map((value) => ({
    value,
    label: value,
  })),
]);
const rangeOptions = computed(() =>
  ranges.map((value) => ({ value, label: m.value.jobs.ranges[value]! })),
);

const filtered = computed(
  () =>
    status.value !== null ||
    runner.value !== null ||
    ticket.value !== null ||
    project.value !== null ||
    !!param('q'),
);
const filterText = computed(() =>
  [
    status.value !== null &&
      m.value.jobs.filter(
        m.value.jobs.status,
        statusOptions.value.find(({ value }) => value === status.value)
          ?.label ?? '',
      ),
    runner.value !== null &&
      m.value.jobs.filter(m.value.jobs.runner, runner.value),
    ticket.value !== null &&
      m.value.jobs.filter(
        m.value.jobs.ticket,
        ticket.value === 'none' ? m.value.jobs.noTicket : `#${ticket.value}`,
      ),
    project.value !== null &&
      m.value.jobs.filter(m.value.jobs.project, project.value),
    param('q') && `“${param('q')}”`,
    m.value.jobs.ranges[range.value],
  ]
    .filter(Boolean)
    .join(' · '),
);
function clearFilters() {
  search.value = '';
  void router.replace({ query: {} });
}
function pickSummary(value: StatusFilter, day = false) {
  void router.replace({
    query: { ...(value && { status: value }), ...(day && { range: '1d' }) },
  });
}
const skeletonWidths = [
  'sk-w55p',
  'sk-w40p',
  'sk-w62p',
  'sk-w48p',
  'sk-w70p',
  'sk-w38p',
  'sk-w58p',
  'sk-w45p',
];
const nextRange = computed(() => ranges[ranges.indexOf(range.value) + 1]);

const opened = ref(new Set<string>());
const closed = ref(new Set<string>());
/** A job waiting for you or failed starts expanded, so its progress shows. */
const isOpen = (job: DevelopJobListItem) =>
  opened.value.has(job.id) ||
  (!closed.value.has(job.id) &&
    (job.status === 'waiting_input' ||
      (job.status === 'failed' &&
        !!now.value &&
        now.value - (job.endedAt ?? 0) < 86_400_000)));
function toggle(job: DevelopJobListItem) {
  const open = isOpen(job);
  const add = open ? closed : opened;
  const remove = open ? opened : closed;
  add.value = new Set([...add.value, job.id]);
  remove.value = new Set([...remove.value].filter((id) => id !== job.id));
}

const active = (job: DevelopJobListItem) =>
  activeJobStatuses.includes(job.status);
const total = (job: DevelopJobListItem) =>
  duration((job.endedAt ?? now.value) - job.startedAt, locale.value);
const quietMs = (job: DevelopJobListItem) =>
  ['running', 'waiting_input', 'waiting_quota'].includes(job.status) &&
  now.value
    ? now.value - (job.lastProgress?.at ?? job.ranAt ?? job.startedAt)
    : undefined;
const idle = (job: DevelopJobListItem) => {
  const ms = quietMs(job);
  return ms === undefined ? '—' : duration(ms, locale.value);
};
const idleWarn = (job: DevelopJobListItem) =>
  (quietMs(job) ?? 0) >= staleProgressMs;
const reason = (job: DevelopJobListItem) =>
  jobReason(job, m.value, zone.value, now.value, locale.value);
const mode = (job: DevelopJobListItem) =>
  job.deliveryMode ? (m.value.jobs.modes[job.deliveryMode] ?? '—') : '—';
function ref_(job: DevelopJobListItem) {
  const delivered = job.delivery;
  if (delivered?.url) {
    const number = /\/(?:pull|merge_requests)\/(\d+)/.exec(delivered.url)?.[1];
    return {
      text: m.value.jobs.prMerged(number ? `#${number}` : ''),
      mono: false,
    };
  }
  if (delivered?.mode === 'direct' && delivered.ref)
    return {
      text: `${delivered.ref}${delivered.sha ? ` @ ${shortSha(delivered.sha)}` : ''}`,
      mono: true,
    };
  return { text: job.branch ?? '—', mono: true };
}
const started = (job: DevelopJobListItem) =>
  job.ranAt && now.value ? shortTime(job.ranAt, zone.value, now.value) : '—';
const ended = (job: DevelopJobListItem) =>
  job.endedAt && now.value
    ? job.ranAt && sameDay(job.ranAt, job.endedAt, zone.value)
      ? clock(job.endedAt, zone.value)
      : shortTime(job.endedAt, zone.value, now.value)
    : '—';
/** The phone card's time: how long an active job has been at it, or when it ended. */
const cardTime = (job: DevelopJobListItem) => {
  if (!now.value) return '';
  if (job.status === 'queued') return m.value.jobs.queuedFor(total(job));
  if (active(job)) return total(job);
  return job.endedAt
    ? sameDay(job.endedAt, now.value, zone.value)
      ? ago(job.endedAt, now.value, locale.value)
      : shortTime(job.endedAt, zone.value, now.value)
    : '';
};
</script>

<template>
  <div class="jobs-page">
    <div class="page-head">
      <h1>{{ m.jobs.title }}</h1>
      <div
        v-if="data && (data.total || filtered)"
        class="summary-chips"
        role="group"
        :aria-label="m.jobs.summary"
      >
        <button type="button" class="chip" @click="pickSummary('running')">
          <span class="dot run" />{{ m.jobs.running }}
          <b>{{ data.summary.running }}</b>
        </button>
        <button
          type="button"
          class="chip chip-wait"
          @click="pickSummary('waiting_input')"
        >
          <span class="dot wait" />{{ m.jobs.waitingInput }}
          <b>{{ data.summary.waitingInput }}</b>
        </button>
        <button type="button" class="chip" @click="pickSummary('queued')">
          <span class="dot neutral" />{{ m.jobs.queued }}
          <b>{{ data.summary.queued }}</b>
        </button>
        <button
          type="button"
          class="chip chip-bad"
          @click="pickSummary('failures', true)"
        >
          <span class="dot bad" />{{ m.jobs.failed24h }}
          <b>{{ data.summary.failed }}</b>
        </button>
        <span v-if="data.summary.waitingQuota" class="muted small">{{
          m.jobs.alsoQuota(data.summary.waitingQuota)
        }}</span>
      </div>
      <span class="grow" />
      <span class="muted small">{{
        data
          ? m.jobs.count(jobs.length)
          : list.pending.value
            ? m.loading
            : m.jobs.count(0).replace('0', '—')
      }}</span>
    </div>

    <div class="jobs-filters">
      <label class="search-field">
        <Search :size="13" aria-hidden="true" />
        <input
          v-model="search"
          type="search"
          :aria-label="m.jobs.searchLabel"
          :placeholder="m.jobs.search"
        />
      </label>
      <FilterMenu
        v-model="status"
        :label="m.jobs.status"
        :options="statusOptions"
      />
      <FilterMenu
        v-model="runner"
        :label="m.jobs.runner"
        :options="runnerOptions"
      />
      <FilterMenu
        v-model="ticket"
        :label="m.jobs.ticket"
        :options="ticketOptions"
      />
      <FilterMenu
        v-model="project"
        :label="m.jobs.project"
        :options="projectOptions"
      />
      <FilterMenu
        v-model="range"
        :label="m.jobs.time"
        :options="rangeOptions"
      />
      <span class="grow" />
      <span class="muted small">{{ m.jobs.sort }}</span>
    </div>

    <section class="jobs-main" :aria-label="m.jobs.title">
      <div v-if="!data && list.error.value" class="jobs-pad">
        <LoadError
          :error="list.error.value"
          details-line
          @retry="list.refresh()"
        />
      </div>
      <div
        v-else-if="!data"
        class="jobs-loading"
        role="status"
        :aria-label="m.loading"
      >
        <div class="job-grid job-head" aria-hidden="true">
          <span />
          <span>{{ m.jobs.columns.id }}</span>
          <span>{{ m.jobs.columns.name }}</span>
          <span>{{ m.jobs.columns.ticket }}</span>
          <span>{{ m.jobs.columns.status }}</span>
          <span>{{ m.jobs.columns.runner }}</span>
          <span>{{ m.jobs.columns.time }}</span>
          <span>{{ m.jobs.columns.idle }}</span>
          <span>{{ m.jobs.columns.delivery }}</span>
          <span>{{ m.jobs.columns.ref }}</span>
          <span>{{ m.jobs.columns.started }}</span>
          <span>{{ m.jobs.columns.ended }}</span>
        </div>
        <div v-for="width in skeletonWidths" :key="width" class="sk-row">
          <span class="sk sk-w64" />
          <span class="sk" :class="width" />
          <span class="grow" />
          <span class="sk sk-w56 sk-h18" />
          <span class="sk sk-w72" />
          <span class="sk sk-w48" />
        </div>
      </div>
      <template v-else>
        <div v-if="!jobs.length && !filtered" class="empty jobs-empty">
          <Play :size="40" class="empty-icon" aria-hidden="true" />
          <strong>{{ m.jobs.empty.title }}</strong>
          <p>{{ m.jobs.empty.body }}</p>
          <NuxtLink to="/runners" class="button-link">{{
            m.jobs.empty.runners
          }}</NuxtLink>
        </div>
        <div v-else-if="!jobs.length" class="jobs-pad">
          <div class="no-match">
            <span>{{ m.jobs.noMatch(filterText) }}</span>
            <span class="grow" />
            <button type="button" class="button-link" @click="clearFilters">
              {{ m.jobs.clearFilters }}
            </button>
          </div>
        </div>
        <div v-else class="table-scroll">
          <div class="job-table">
            <div class="job-grid job-head">
              <span />
              <span>{{ m.jobs.columns.id }}</span>
              <span>{{ m.jobs.columns.name }}</span>
              <span>{{ m.jobs.columns.ticket }}</span>
              <span>{{ m.jobs.columns.status }}</span>
              <span>{{ m.jobs.columns.runner }}</span>
              <span>{{ m.jobs.columns.time }}</span>
              <span>{{ m.jobs.columns.idle }}</span>
              <span>{{ m.jobs.columns.delivery }}</span>
              <span>{{ m.jobs.columns.ref }}</span>
              <span>{{ m.jobs.columns.started }}</span>
              <span>{{ m.jobs.columns.ended }}</span>
            </div>
            <div
              v-for="job in jobs"
              :key="job.id"
              class="job-row"
              :class="{ waiting: job.status === 'waiting_input' }"
            >
              <div class="job-grid">
                <button
                  type="button"
                  class="expand"
                  :aria-expanded="isOpen(job)"
                  :aria-label="m.jobs.expand"
                  @click="toggle(job)"
                >
                  ›
                </button>
                <NuxtLink :to="`/jobs/${job.id}`" class="id">{{
                  shortJobId(job.id)
                }}</NuxtLink>
                <span class="truncate label">{{ job.label }}</span>
                <span>
                  <NuxtLink
                    v-if="job.ticketId !== null"
                    :to="`/develop/${job.ticketId}`"
                    class="mono small"
                    >#{{ job.ticketId }}</NuxtLink
                  >
                  <span v-else class="muted mono small">—</span>
                </span>
                <span class="status-cell">
                  <StatusBadge
                    :tone="runnerJobTone(job.status)"
                    :text="m.jobStatus[job.status]"
                  />
                  <span v-if="reason(job)" class="small muted wrap-any">{{
                    reason(job)
                  }}</span>
                </span>
                <span class="truncate">{{ job.runnerId ?? '—' }}</span>
                <span
                  >{{ total(job)
                  }}<span class="muted"
                    >／{{ duration(job.activeMs, locale) }}</span
                  ></span
                >
                <span
                  :class="
                    idleWarn(job)
                      ? 'text-warn'
                      : idle(job) === '—'
                        ? 'muted'
                        : ''
                  "
                  >{{ idle(job) }}</span
                >
                <span class="truncate">{{ mode(job) }}</span>
                <span
                  class="truncate"
                  :class="{ mono: ref_(job).mono, small: ref_(job).mono }"
                  :title="ref_(job).text"
                  >{{ ref_(job).text }}</span
                >
                <span class="mono small muted">{{ started(job) }}</span>
                <span class="mono small muted">{{ ended(job) }}</span>
              </div>
              <NuxtLink :to="`/jobs/${job.id}`" class="job-card">
                <span class="row">
                  <span class="id">{{ shortJobId(job.id) }}</span>
                  <StatusBadge
                    :tone="runnerJobTone(job.status)"
                    :text="m.jobStatus[job.status]"
                  />
                  <span class="grow" />
                  <span class="small muted">{{ cardTime(job) }}</span>
                </span>
                <span class="row card-title">
                  <span class="truncate label">{{ job.label }}</span>
                  <span class="mono small muted">{{
                    job.ticketId === null ? '—' : `#${job.ticketId}`
                  }}</span>
                </span>
                <span v-if="reason(job)" class="small wrap-any text-warn">{{
                  reason(job)
                }}</span>
                <span class="small muted"
                  >{{ job.runnerId ?? '—' }} · {{ total(job) }}／{{
                    duration(job.activeMs, locale)
                  }}
                  · {{ m.jobs.idle(idle(job)) }}</span
                >
                <span class="mono small muted truncate">{{
                  ref_(job).text
                }}</span>
              </NuxtLink>
              <div v-if="isOpen(job)" class="job-expand">
                <div class="small muted label">{{ m.jobs.recent }}</div>
                <div
                  v-for="(line, index) in job.recentProgress"
                  :key="index"
                  class="progress-line"
                >
                  <span class="mono small muted">{{
                    shortTime(line.at, zone, now || line.at)
                  }}</span>
                  <span class="wrap-any">{{ line.text }}</span>
                </div>
                <div v-if="!job.recentProgress.length" class="muted small">
                  {{ m.jobs.noProgress }}
                </div>
                <NuxtLink :to="`/jobs/${job.id}`" class="small">{{
                  m.jobs.openJob
                }}</NuxtLink>
              </div>
            </div>
          </div>
        </div>
        <div v-if="jobs.length" class="jobs-foot muted small">
          {{ m.jobs.shown(m.jobs.ranges[range]!, jobs.length) }}
          <template v-if="nextRange">
            ·
            <button
              type="button"
              class="link-button"
              @click="range = nextRange"
            >
              {{ m.jobs.loadEarlier }}
            </button>
          </template>
        </div>
      </template>
    </section>
  </div>
</template>
