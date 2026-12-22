<script setup lang="ts">
import type {
  DevelopJob,
  DevelopReader,
  DevelopRunner,
} from '@tsugimori/plugin-sdk';

import { Server, TriangleAlert } from '@lucide/vue';

import { jobReason, runnerJobTone } from '../lib/jobs.ts';
import { shortJobId, shortSha } from '../lib/status.ts';
import { ago, clock, duration, monthDay, sameDay } from '../lib/time.ts';

type RunnerJobs = ReturnType<DevelopReader['runnerJobs']>;

const addCommand = '/setup add runner';
const day = 86_400_000;
const { locale, m, now, zone } = useConsole();
useHead({ title: () => m.value.runners.title });
const runners = useApi<DevelopRunner[]>(() => '/api/runners');
const jobs = useApi<RunnerJobs>(() => '/api/runner-jobs');

const error = computed(() => runners.error.value ?? jobs.error.value);
const ready = computed(() => !!runners.data.value && !!jobs.data.value);
const revision = computed(() => jobs.data.value?.revision ?? '');
const list = computed(() => runners.data.value ?? []);
const jobsOf = (id: string) =>
  jobs.data.value?.runners.find(({ runnerId }) => runnerId === id) ?? {
    live: [],
    recent: [],
  };
const free = (runner: DevelopRunner) =>
  runner.max === null ? 0 : runner.max - (runner.used ?? 0);
const summary = computed(() => {
  const connected = list.value.filter(({ connected }) => connected);
  return m.value.runners.summary(
    list.value.length,
    connected.length,
    list.value.length - connected.length,
    connected.reduce((sum, runner) => sum + free(runner), 0),
    connected.reduce((sum, runner) => sum + (runner.max ?? 0), 0),
    (jobs.data.value?.runners ?? []).reduce(
      (sum, { live }) =>
        sum + live.filter(({ status }) => status === 'queued').length,
      0,
    ),
  );
});
const addHint = computed(() => m.value.runners.addHint(addCommand));
const versionState = (runner: DevelopRunner) =>
  !runner.revision || !revision.value
    ? 'unknown'
    : runner.revision === revision.value
      ? 'match'
      : 'differs';
const loginDays = (runner: DevelopRunner) =>
  runner.loginExpiresAt === null || !now.value
    ? undefined
    : Math.max(0, Math.ceil((runner.loginExpiresAt - now.value) / day));
function claudeText(runner: DevelopRunner) {
  const days = loginDays(runner);
  const parts = [
    runner.claude ? (m.value.runners.login[runner.claude.login] ?? '') : '',
    days !== undefined ? m.value.runners.loginLeft(days) : '',
    runner.claude?.account
      ? m.value.runners.account(runner.claude.account)
      : '',
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : m.value.runners.unknown;
}
/** Why the runner's Claude CLI differs from the version it follows. */
function cliNote(runner: DevelopRunner) {
  const claude = runner.claude;
  if (!claude?.cliTarget || claude.cliVersion === claude.cliTarget) return '';
  return claude.cliError
    ? m.value.runners.cliError(claude.cliTarget, claude.cliError)
    : m.value.runners.cliWaiting(claude.cliTarget);
}
const execText = (runner: DevelopRunner) =>
  runner.backend
    ? (m.value.runners.execText[runner.backend]?.(runner.id) ?? runner.backend)
    : m.value.runners.unknown;
function warning(runner: DevelopRunner) {
  const gateway = revision.value ? shortSha(revision.value) : '';
  if (!runner.connected) {
    const since = runner.offlineSince;
    const interrupted = jobsOf(runner.id).recent.find(
      (job) =>
        job.status === 'interrupted' &&
        job.stateReason === 'runner_offline' &&
        since !== null &&
        (job.endedAt ?? 0) >= since,
    );
    return since && now.value
      ? m.value.runners.offlineNote(
          duration(now.value - since, locale.value),
          versionState(runner) === 'differs' ? gateway : '',
          interrupted
            ? m.value.runners.interruptedNote(
                shortJobId(interrupted.id),
                clock(interrupted.endedAt!, zone.value),
              )
            : '',
        )
      : '';
  }
  return versionState(runner) === 'differs'
    ? m.value.runners.differs(gateway)
    : '';
}

/** The second line of a job row: why it waits, or how it ended. */
function jobNote(job: DevelopJob) {
  if (job.status === 'running')
    return job.lastProgress && now.value
      ? m.value.runners.progressAgo(
          ago(job.lastProgress.at, now.value, locale.value),
        )
      : '';
  if (job.status === 'done') {
    const delivered = job.delivery;
    if (delivered?.url) {
      const number = /\/(?:pull|merge_requests)\/(\d+)/.exec(
        delivered.url,
      )?.[1];
      return m.value.runners.delivered.pr(number ? `#${number}` : '');
    }
    if (delivered?.mode === 'direct')
      return m.value.runners.delivered.direct(delivered.ref ?? '');
    if (delivered?.mode === 'branch') return m.value.runners.delivered.branch;
    return '';
  }
  return jobReason(job, m.value, zone.value, now.value, locale.value);
}
const noteTone = (job: DevelopJob) =>
  ({ waiting_quota: 'text-warn', waiting_input: 'text-wait' })[
    job.status as string
  ] ??
  (['failed', 'interrupted', 'timed_out'].includes(job.status)
    ? 'text-bad'
    : 'muted');
function jobTime(job: DevelopJob) {
  if (!now.value) return '';
  if (!job.endedAt) return duration(now.value - job.startedAt, locale.value);
  return sameDay(job.endedAt, now.value, zone.value)
    ? m.value.runners.today(clock(job.endedAt, zone.value))
    : monthDay(job.endedAt, zone.value);
}

const copied = ref(false);
async function copyCommand() {
  await navigator.clipboard.writeText(addCommand);
  copied.value = true;
}
function retry() {
  void runners.refresh();
  void jobs.refresh();
}
</script>

<template>
  <div class="runners-page">
    <div class="page-head">
      <h1>{{ m.runners.title }}</h1>
      <span v-if="ready && list.length" class="muted">{{ summary }}</span>
      <span class="grow" />
      <span class="muted small"
        >{{ m.runners.gateway }}
        <span class="mono fg">{{
          revision ? shortSha(revision) : '—'
        }}</span></span
      >
      <span class="muted small"
        >{{ addHint[0] }}<code class="mono fg">{{ addHint[1] }}</code
        >{{ addHint[2] }}</span
      >
    </div>

    <div class="runners-body">
      <LoadError
        v-if="error && !ready"
        :error="error"
        details-line
        @retry="retry"
      />
      <div
        v-else-if="!ready"
        class="runners-body-list"
        role="status"
        :aria-label="m.loading"
      >
        <div v-for="n in 2" :key="n" class="card">
          <div class="sk-panel-head">
            <span class="sk sk-w140 sk-h16" />
            <span class="sk sk-w60 sk-h18" />
            <span class="grow" />
            <span class="sk sk-w90" />
          </div>
          <div class="sk-wrap">
            <span class="sk sk-w160" />
            <span class="sk sk-w200" />
            <span class="sk sk-w120" />
            <span class="sk sk-w180" />
          </div>
          <div class="sk-stack">
            <span class="sk sk-w70p" />
            <span class="sk sk-w55p" />
            <span class="sk sk-w62p" />
          </div>
        </div>
      </div>
      <div v-else-if="!list.length" class="card runners-empty">
        <div class="empty">
          <Server :size="40" class="empty-icon" aria-hidden="true" />
          <strong>{{ m.runners.empty.title }}</strong>
          <p>{{ m.runners.empty.body }}</p>
        </div>
        <div class="command-box">
          <pre class="mono">{{ addCommand }}</pre>
          <div class="row center">
            <Button
              size="small"
              :label="copied ? m.runners.empty.copied : m.runners.empty.copy"
              @click="copyCommand"
            />
          </div>
        </div>
      </div>
      <div v-else class="runners-body-list">
        <section
          v-for="runner in list"
          :key="runner.id"
          class="card runner-card"
          :class="{
            offline: !runner.connected,
            differs: runner.connected && versionState(runner) === 'differs',
          }"
          :aria-label="runner.id"
        >
          <div class="card-head runner-head">
            <span
              class="runner-dot"
              :class="
                !runner.connected
                  ? 'off'
                  : versionState(runner) === 'differs'
                    ? 'warn'
                    : 'ok'
              "
              aria-hidden="true"
            />
            <h2 class="wrap-any">{{ runner.id }}</h2>
            <StatusBadge
              :tone="runner.connected ? 'ok' : 'neutral'"
              :text="runner.connected ? m.runners.connected : m.runners.offline"
            />
            <span
              v-if="!runner.connected && runner.offlineSince && now"
              class="small muted"
              >{{
                m.runners.offlineSince(
                  monthDay(runner.offlineSince, zone),
                  ago(runner.offlineSince, now, locale),
                )
              }}</span
            >
            <span class="grow" />
            <span
              >{{ m.runners.free }}
              <b>{{
                runner.connected && runner.max !== null ? free(runner) : '—'
              }}</b><span class="muted">／{{ runner.max ?? '—' }}</span></span
            >
          </div>
          <div v-if="warning(runner)" class="runner-warning" role="note">
            <TriangleAlert :size="16" aria-hidden="true" />
            <span>{{ warning(runner) }}</span>
          </div>
          <dl class="runner-facts">
            <div>
              <dt>{{ m.runners.version }}</dt>
              <dd class="row">
                <span class="mono" :title="runner.revision ?? undefined">{{
                  runner.revision ? shortSha(runner.revision) : '—'
                }}</span>
                <StatusBadge
                  :tone="
                    versionState(runner) === 'match'
                      ? 'ok'
                      : versionState(runner) === 'differs'
                        ? 'warn'
                        : 'neutral'
                  "
                  :text="
                    versionState(runner) === 'match'
                      ? m.runners.versionMatch
                      : versionState(runner) === 'differs'
                        ? m.runners.versionDiffers
                        : m.runners.versionUnknown
                  "
                />
              </dd>
            </div>
            <div>
              <dt>{{ m.runners.exec }}</dt>
              <dd class="wrap-any">{{ execText(runner) }}</dd>
            </div>
            <div>
              <dt>{{ m.runners.claude }}</dt>
              <dd class="wrap-any">{{ claudeText(runner) }}</dd>
            </div>
            <div>
              <dt>{{ m.runners.cli }}</dt>
              <dd class="runner-cli">
                <span class="row">
                  <span v-if="runner.claude?.cliVersion" class="mono">{{
                    runner.claude.cliVersion
                  }}</span>
                  <span v-else class="muted">{{ m.runners.unknown }}</span>
                  <StatusBadge
                    v-if="cliNote(runner)"
                    :tone="runner.claude?.cliError ? 'warn' : 'neutral'"
                    :text="m.runners.cliTarget(runner.claude!.cliTarget!)"
                  />
                </span>
                <span
                  v-if="cliNote(runner)"
                  class="small wrap-any"
                  :class="runner.claude?.cliError ? 'text-warn' : 'muted'"
                  >{{ cliNote(runner) }}</span
                >
              </dd>
            </div>
            <div>
              <dt>{{ m.runners.quota }}</dt>
              <dd>
                <span
                  class="badge"
                  :class="runner.waitingQuota ? 'tone-warn' : 'tone-outline'"
                  >{{ m.runners.quotaJobs(runner.waitingQuota) }}</span
                >
              </dd>
            </div>
            <div class="full">
              <dt>{{ m.runners.tools }}</dt>
              <dd class="row">
                <template v-if="runner.tools?.length">
                  <span
                    v-for="tool in runner.tools"
                    :key="tool.name"
                    class="badge"
                    :class="tool.loggedIn ? 'tone-outline' : 'tone-neutral'"
                    >{{ m.runners.toolState(tool.name, tool.loggedIn) }}</span
                  >
                </template>
                <span v-else-if="runner.tools" class="badge tone-neutral">{{
                  m.runners.noTools
                }}</span>
                <span v-else class="muted">{{ m.runners.unknown }}</span>
              </dd>
            </div>
          </dl>
          <div class="runner-jobs">
            <div class="runner-col">
              <div class="sub">
                {{ m.runners.live }}
                <span>{{
                  m.runners.countJobs(jobsOf(runner.id).live.length)
                }}</span>
              </div>
              <NuxtLink
                v-for="job in jobsOf(runner.id).live"
                :key="job.id"
                :to="`/jobs/${job.id}`"
                class="runner-job"
              >
                <span class="mono job-link">{{ shortJobId(job.id) }}</span>
                <span class="job-name">
                  <span class="truncate">{{ job.label }}</span>
                  <span
                    v-if="jobNote(job)"
                    class="small wrap-any"
                    :class="noteTone(job)"
                    >{{ jobNote(job) }}</span
                  >
                </span>
                <span
                  class="mono small"
                  :class="job.ticketId === null ? 'muted' : 'ticket-ref'"
                  >{{ job.ticketId === null ? '—' : `#${job.ticketId}` }}</span
                >
                <span class="job-state">
                  <StatusBadge
                    :tone="runnerJobTone(job.status)"
                    :text="m.jobStatus[job.status]"
                  />
                  <span class="mono muted tiny">{{ jobTime(job) }}</span>
                </span>
              </NuxtLink>
              <div
                v-if="!jobsOf(runner.id).live.length"
                class="runner-none muted"
              >
                {{
                  runner.connected ? m.runners.liveEmpty : m.runners.liveOffline
                }}
              </div>
            </div>
            <div class="runner-col">
              <div class="sub">
                {{ m.runners.recent }}
                <span>{{
                  m.runners.countJobs(jobsOf(runner.id).recent.length)
                }}</span>
              </div>
              <NuxtLink
                v-for="job in jobsOf(runner.id).recent"
                :key="job.id"
                :to="`/jobs/${job.id}`"
                class="runner-job"
              >
                <span class="mono job-link">{{ shortJobId(job.id) }}</span>
                <span class="job-name">
                  <span class="truncate">{{ job.label }}</span>
                  <span
                    v-if="jobNote(job)"
                    class="small wrap-any"
                    :class="noteTone(job)"
                    >{{ jobNote(job) }}</span
                  >
                </span>
                <span
                  class="mono small"
                  :class="job.ticketId === null ? 'muted' : 'ticket-ref'"
                  >{{ job.ticketId === null ? '—' : `#${job.ticketId}` }}</span
                >
                <span class="job-state">
                  <StatusBadge
                    :tone="runnerJobTone(job.status)"
                    :text="m.jobStatus[job.status]"
                  />
                  <span class="mono muted tiny">{{ jobTime(job) }}</span>
                </span>
              </NuxtLink>
              <div
                v-if="!jobsOf(runner.id).recent.length"
                class="runner-none muted"
              >
                {{ m.runners.recentEmpty }}
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>
