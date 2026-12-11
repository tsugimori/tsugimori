<script setup lang="ts">
import type {
  DevelopActivity,
  DevelopJob,
  DevelopOverview,
  DevelopTicketStatus,
  DevelopTicketSummary,
} from '@tsugimori/plugin-sdk';

import { MessageSquareText } from '@lucide/vue';

import { runnerJobTone } from '../../lib/jobs.ts';
import {
  deliveryState,
  deliveryTone,
  shortJobId,
  shortSha,
  staleMinutes,
  ticketStatusOrder,
  ticketTone,
} from '../../lib/status.ts';
import { ago, clock, dateTime, duration } from '../../lib/time.ts';

/** Done tickets shown before "Show all". */
const doneShown = 5;
/** Widths of the loading placeholders. */
const skWidths = [62, 48, 71, 55, 40, 66, 52];

const { locale, m, now, platform, zone } = useConsole();
const overview = useApi<DevelopOverview>(() => '/api/develop');
const activity = useApi<DevelopActivity>(() => '/api/develop/activity');
useHead({ title: () => m.value.list.title });

const project = ref<string | null>(null);
const chat = ref<string | null>(null);
const runner = ref<string | null>(null);
const showAllDone = ref(false);

const chatKey = (value: { adapterId: string; chatId: string }) =>
  JSON.stringify([value.adapterId, value.chatId]);

const all = computed(() => ({ label: m.value.list.all, value: null }));
const projectOptions = computed(() => [
  all.value,
  ...(overview.data.value?.projects ?? []).map((value) => ({
    label: value,
    value,
  })),
]);
const chatOptions = computed(() => [
  all.value,
  ...(overview.data.value?.chats ?? []).map((value) => ({
    label: value.title,
    value: chatKey(value),
  })),
]);
const runnerOptions = computed(() => [
  all.value,
  ...[
    ...new Set([
      ...(overview.data.value?.tickets ?? []).flatMap(({ runners }) => runners),
      ...(activity.data.value?.runners ?? []).map(({ id }) => id),
    ]),
  ]
    .sort()
    .map((value) => ({ label: value, value })),
]);

const filtered = computed(() =>
  (overview.data.value?.tickets ?? []).filter(
    (ticket) =>
      (project.value === null || ticket.project === project.value) &&
      (chat.value === null ||
        (ticket.chat !== null && chatKey(ticket.chat) === chat.value)) &&
      (runner.value === null || ticket.runners.includes(runner.value)),
  ),
);
const filterText = computed(() =>
  [
    project.value,
    chatOptions.value.find(({ value }) => value === chat.value && value)?.label,
    runner.value,
  ]
    .filter(Boolean)
    .join(' · '),
);
const groups = computed(() =>
  ticketStatusOrder
    .map((status) => {
      const tickets = filtered.value.filter((item) => item.status === status);
      const limited =
        status === 'done' && !showAllDone.value
          ? tickets.slice(0, doneShown)
          : tickets;
      return { status, tickets, shown: limited };
    })
    .filter(({ tickets }) => tickets.length),
);
function clearFilters() {
  project.value = null;
  chat.value = null;
  runner.value = null;
}

/** The platform most tickets are discussed on, for the side column's wording. */
const mainPlatform = computed(() => {
  const counts = new Map<string, number>();
  for (const { chat: where } of overview.data.value?.tickets ?? [])
    if (where?.platformName)
      counts.set(where.platformName, (counts.get(where.platformName) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
});
const mainChatUrl = computed(
  () =>
    overview.data.value?.tickets.find(({ chat: where }) => where?.url)?.chat
      ?.url ?? null,
);

const questions = computed(() => activity.data.value?.questions ?? []);
const oldestWait = computed(() =>
  questions.value.length && now.value
    ? duration(
        now.value -
          Math.min(...questions.value.map(({ createdAt }) => createdAt)),
        locale.value,
      )
    : '',
);
const jobs = computed(() => activity.data.value?.jobs ?? []);
const jobCount = computed(() => ({
  active: jobs.value.filter(({ status }) =>
    ['running', 'queued'].includes(status),
  ).length,
  paused: jobs.value.filter(({ status }) => status === 'waiting_quota').length,
  waiting: jobs.value.filter(({ status }) => status === 'waiting_input').length,
  failed: jobs.value.filter(({ status }) =>
    ['failed', 'timed_out', 'interrupted'].includes(status),
  ).length,
}));
const freeSlots = computed(() =>
  (activity.data.value?.runners ?? [])
    .filter(({ connected }) => connected)
    .reduce(
      (sum, { max, used }) => sum + Math.max(0, (max ?? 0) - (used ?? 0)),
      0,
    ),
);
const deliveries = computed(() => activity.data.value?.deliveries ?? []);

function jobNote(job: DevelopJob) {
  const quiet = now.value ? staleMinutes(job, now.value) : undefined;
  if (quiet !== undefined) return m.value.side.quiet(quiet);
  if (job.question) return job.question.text;
  return job.error ?? job.stateReason ?? '';
}
/** Total time of a job, from creation to its end or now. */
const jobTotal = (job: DevelopJob) =>
  Math.max(0, (job.endedAt ?? now.value) - job.startedAt);
/** The share of the total time the job spent working, for its bar. */
const jobRatio = (job: DevelopJob) =>
  `${Math.min(100, Math.round((job.activeMs / (jobTotal(job) || 1)) * 100))}%`;
const jobTime = (job: DevelopJob) =>
  job.endedAt
    ? m.value.side.jobEnded(
        duration(jobTotal(job), locale.value),
        clock(job.endedAt, zone.value),
      )
    : m.value.side.jobTime(
        duration(jobTotal(job), locale.value),
        duration(job.activeMs, locale.value),
      );
const groupDot: Partial<Record<DevelopTicketStatus, string>> = {
  discussing: 'var(--primary)',
  in_progress: 'var(--run)',
  todo: 'var(--neutral)',
  done: 'var(--ok)',
};

/** Whether the phone row has tags for questions, jobs or delivery; else it shows the project. */
const hasStatusTags = (ticket: DevelopTicketSummary) =>
  !!(
    ticket.openQuestions ||
    ticket.jobCounts.active ||
    ticket.jobCounts.failed ||
    ticket.delivery.merged ||
    ticket.delivery.deployed
  );

function sub(ticket: DevelopTicketSummary) {
  return [
    ticket.project,
    ticket.parentId !== null && m.value.list.parent(ticket.parentId),
    ticket.childIds.length &&
      m.value.list.children(ticket.childIds.map((id) => `#${id}`).join(', ')),
    ticket.kind === 'ops' && m.value.kind.ops,
  ].filter(Boolean);
}
const statusText = (status: DevelopTicketStatus) =>
  m.value.ticketStatus[status];
const sentNote = ref<string>();
function onSent(id: string) {
  sentNote.value = id;
  void activity.refresh();
  void overview.refresh();
}
function refreshAll() {
  void overview.refresh();
  void activity.refresh();
}
</script>

<template>
  <div class="dev-list">
    <div class="dev-bar">
      <FilterMenu
        v-model="project"
        :label="m.list.project"
        :options="projectOptions"
      />
      <FilterMenu v-model="chat" :label="m.list.chat" :options="chatOptions" />
      <FilterMenu
        v-model="runner"
        :label="m.list.runner"
        :options="runnerOptions"
      />
      <span class="grow" />
      <span class="muted small">{{
        overview.data.value
          ? m.list.count(filtered.length)
          : overview.error.value
            ? m.list.count(0).replace('0', '—')
            : m.loading
      }}</span>
    </div>

    <div class="dev-body">
      <section class="dev-main" :aria-label="m.list.title">
        <div
          v-if="!overview.data.value && overview.error.value"
          class="dev-pad"
        >
          <ErrorPanel
            :error="overview.error.value"
            @retry="overview.refresh()"
          />
          <p class="dev-note">{{ m.list.errorNote }}</p>
        </div>
        <div
          v-else-if="!overview.data.value"
          role="status"
          :aria-label="m.loading"
        >
          <template v-for="g in 3" :key="g">
            <div class="dev-sk-head">
              <span class="dev-sk dev-sk-dot" /><span class="dev-sk dev-w56" />
            </div>
            <div v-for="r in 3" :key="r" class="dev-sk-row">
              <span class="dev-sk dev-w32" />
              <span
                class="dev-sk"
                :class="`dev-wp${skWidths[(g * 3 + r) % skWidths.length]}`"
              />
              <span class="grow" />
              <span class="dev-sk dev-w48 dev-h16" />
              <span class="dev-sk dev-w40" />
              <span class="dev-sk dev-w36" />
            </div>
          </template>
        </div>
        <template v-else>
          <div v-if="!overview.data.value.tickets.length" class="dev-empty">
            <MessageSquareText
              :size="40"
              class="empty-icon"
              aria-hidden="true"
            />
            <strong>{{ m.list.empty.title }}</strong>
            <p>{{ m.list.empty.body }}</p>
            <a
              v-if="mainChatUrl"
              class="button-link"
              :href="mainChatUrl"
              target="_blank"
              rel="noopener noreferrer"
              >{{ m.list.empty.open(platform(mainPlatform)) }}</a
            >
          </div>
          <div v-else-if="!filtered.length" class="dev-pad">
            <div class="no-match">
              <span>{{ m.list.noMatch(filterText) }}</span>
              <span class="grow" />
              <button type="button" class="button-link" @click="clearFilters">
                {{ m.list.clearFilters }}
              </button>
            </div>
          </div>

          <div v-if="groups.length" class="dev-wide table-scroll">
            <template v-for="(group, index) in groups" :key="group.status">
              <div class="dev-group">
                <span
                  class="dot"
                  :style="{
                    background: groupDot[group.status] ?? 'var(--muted)',
                  }"
                />{{ statusText(group.status)
                }}<span class="muted"
                  >{{ group.tickets.length
                  }}<template v-if="group.shown.length < group.tickets.length">
                    · {{ m.list.doneShown(group.shown.length) }}</template
                  ></span
                >
              </div>
              <table class="dev-table" :aria-label="statusText(group.status)">
                <colgroup>
                  <col class="dev-wp7" />
                  <col class="dev-wp41" />
                  <col class="dev-wp10" />
                  <col class="dev-wp7" />
                  <col class="dev-wp9" />
                  <col class="dev-wp16" />
                  <col class="dev-wp10" />
                </colgroup>
                <thead :class="{ 'dev-hidden': index > 0 }">
                  <tr>
                    <th>{{ m.list.columns.id }}</th>
                    <th>{{ m.list.columns.title }}</th>
                    <th>{{ m.list.columns.status }}</th>
                    <th>{{ m.list.columns.questions }}</th>
                    <th>{{ m.list.columns.jobs }}</th>
                    <th>{{ m.list.columns.delivery }}</th>
                    <th class="end">{{ m.list.columns.updated }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="ticket in group.shown" :key="ticket.id">
                    <td>
                      <NuxtLink :to="`/develop/${ticket.id}`" class="mono muted"
                        >#{{ ticket.id }}</NuxtLink
                      >
                    </td>
                    <td>
                      <NuxtLink
                        :to="`/develop/${ticket.id}`"
                        class="dev-title"
                        :class="{
                          muted:
                            group.status === 'deferred' ||
                            group.status === 'dropped',
                          struck: group.status === 'dropped',
                        }"
                        >{{ ticket.title }}</NuxtLink
                      >
                      <span
                        v-if="sub(ticket).length"
                        class="muted small dev-sub"
                      >
                        {{ sub(ticket).join(' · ') }}</span
                      >
                    </td>
                    <td>
                      <StatusBadge
                        :tone="ticketTone(ticket.status)"
                        :text="statusText(ticket.status)"
                      />
                    </td>
                    <td>
                      <StatusBadge
                        v-if="ticket.openQuestions"
                        tone="wait"
                        :text="`? ${ticket.openQuestions}`"
                      />
                      <span v-else class="muted">—</span>
                    </td>
                    <td>
                      <template
                        v-if="
                          ticket.jobCounts.active || ticket.jobCounts.failed
                        "
                      >
                        <StatusBadge
                          v-if="ticket.jobCounts.active"
                          tone="run"
                          :text="`▶ ${ticket.jobCounts.active}`"
                        />
                        {{ ' ' }}
                        <StatusBadge
                          v-if="ticket.jobCounts.failed"
                          tone="bad"
                          :text="`× ${ticket.jobCounts.failed}`"
                        />
                      </template>
                      <span v-else class="muted">—</span>
                    </td>
                    <td>
                      <template
                        v-if="
                          ticket.delivery.merged || ticket.delivery.deployed
                        "
                      >
                        <span class="mono">{{
                          shortSha(
                            (ticket.delivery.merged ??
                              ticket.delivery.deployed)!.sha,
                          )
                        }}</span>
                        →
                        <StatusBadge
                          :tone="
                            deliveryTone(
                              deliveryState(ticket.delivery, ticket.status),
                            )
                          "
                          :text="
                            m.delivery[
                              deliveryState(ticket.delivery, ticket.status)
                            ]
                          "
                        />
                      </template>
                      <a
                        v-else-if="ticket.pr"
                        :href="ticket.pr.url"
                        target="_blank"
                        rel="noopener noreferrer"
                        class="muted"
                        >PR
                        {{ ticket.pr.number ? `#${ticket.pr.number}` : '' }}</a
                      >
                      <span v-else class="muted">—</span>
                    </td>
                    <td class="end muted">
                      <span
                        v-if="now"
                        :title="dateTime(ticket.updatedAt, zone)"
                        >{{ ago(ticket.updatedAt, now, locale) }}</span
                      >
                    </td>
                  </tr>
                </tbody>
              </table>
              <div
                v-if="
                  group.status === 'done' && group.tickets.length > doneShown
                "
                class="dev-more"
              >
                <button
                  type="button"
                  class="link-button small"
                  @click="showAllDone = !showAllDone"
                >
                  {{
                    showAllDone
                      ? m.list.showFewer
                      : m.list.showAll(group.tickets.length)
                  }}
                </button>
              </div>
            </template>
          </div>

          <div v-if="groups.length" class="dev-phone">
            <template v-for="group in groups" :key="group.status">
              <div class="dev-group">
                <span
                  class="dot"
                  :style="{
                    background: groupDot[group.status] ?? 'var(--muted)',
                  }"
                />{{ statusText(group.status)
                }}<span class="muted">{{ group.tickets.length }}</span>
              </div>
              <NuxtLink
                v-for="ticket in group.shown"
                :key="ticket.id"
                :to="`/develop/${ticket.id}`"
                class="dev-card"
              >
                <span class="row-top">
                  <span class="mono muted">#{{ ticket.id }}</span>
                  <span class="truncate dev-title grow">{{
                    ticket.title
                  }}</span>
                  <span v-if="now" class="small muted">{{
                    ago(ticket.updatedAt, now, locale)
                  }}</span>
                </span>
                <span class="dev-tags">
                  <StatusBadge
                    v-if="ticket.openQuestions"
                    tone="wait"
                    :text="`? ${ticket.openQuestions}`"
                  />
                  <StatusBadge
                    v-if="ticket.jobCounts.active"
                    tone="run"
                    :text="`▶ ${ticket.jobCounts.active}`"
                  />
                  <StatusBadge
                    v-if="ticket.jobCounts.failed"
                    tone="bad"
                    :text="`× ${ticket.jobCounts.failed}`"
                  />
                  <StatusBadge
                    v-if="ticket.delivery.merged || ticket.delivery.deployed"
                    :tone="
                      deliveryTone(
                        deliveryState(ticket.delivery, ticket.status),
                      )
                    "
                    :text="`${shortSha((ticket.delivery.merged ?? ticket.delivery.deployed)!.sha)} ${m.delivery[deliveryState(ticket.delivery, ticket.status)]}`"
                  />
                  <StatusBadge
                    v-if="ticket.project && !hasStatusTags(ticket)"
                    tone="neutral"
                    :text="ticket.project"
                  />
                </span>
              </NuxtLink>
              <div
                v-if="
                  group.status === 'done' && group.tickets.length > doneShown
                "
                class="dev-more"
              >
                <button
                  type="button"
                  class="link-button small"
                  @click="showAllDone = !showAllDone"
                >
                  {{
                    showAllDone
                      ? m.list.showFewer
                      : m.list.showAll(group.tickets.length)
                  }}
                </button>
              </div>
            </template>
          </div>

          <template v-if="overview.data.value.unticketedJobs.length">
            <div class="dev-group dev-loose">
              <span class="dot dot-ring" />{{ m.list.loose.title
              }}<span class="muted">{{
                overview.data.value.unticketedJobs.length
              }}</span>
            </div>
            <div class="table-scroll">
              <table class="dev-table dev-loose-table">
                <colgroup>
                  <col class="dev-wp34" />
                  <col class="dev-wp16" />
                  <col class="dev-wp22" />
                  <col class="dev-wp12" />
                  <col class="dev-wp16" />
                </colgroup>
                <thead>
                  <tr>
                    <th>{{ m.list.loose.job }}</th>
                    <th>{{ m.list.loose.status }}</th>
                    <th>{{ m.list.loose.runner }}</th>
                    <th>{{ m.list.loose.total }}</th>
                    <th class="end">{{ m.list.loose.ended }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="job in overview.data.value.unticketedJobs"
                    :key="job.id"
                  >
                    <td>
                      <NuxtLink :to="`/jobs/${job.id}`" class="mono">{{
                        shortJobId(job.id)
                      }}</NuxtLink>
                      <span class="muted dev-sub">{{ job.label }}</span>
                    </td>
                    <td>
                      <StatusBadge
                        :tone="runnerJobTone(job.status)"
                        :text="m.jobStatus[job.status]"
                      />
                    </td>
                    <td>{{ job.runnerId ?? '—' }}</td>
                    <td>{{ duration(job.activeMs, locale) }}</td>
                    <td class="end muted">
                      {{
                        job.endedAt
                          ? dateTime(job.endedAt, zone, now)
                          : m.list.loose.running
                      }}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </template>
        </template>
      </section>

      <aside class="dev-rail">
        <section class="dev-turn" :aria-label="m.side.yourTurn">
          <div class="dev-rail-head">
            <h2>{{ m.side.yourTurn }}</h2>
            <StatusBadge
              v-if="activity.data.value"
              tone="wait"
              :text="String(questions.length)"
            />
            <span class="grow" />
            <span v-if="oldestWait" class="small muted">{{
              m.side.oldest(oldestWait)
            }}</span>
          </div>
          <div v-if="sentNote" class="dev-rail-item sent-state" role="status">
            ✓ {{ m.sentItem(sentNote) }}
          </div>
          <template v-if="!activity.data.value && activity.pending.value">
            <div v-for="n in 3" :key="n" class="dev-rail-item dev-sk-item">
              <span class="dev-sk dev-wp40" /><span
                class="dev-sk"
                :class="`dev-wp${skWidths[n]}`"
              />
            </div>
          </template>
          <div
            v-else-if="activity.data.value && !questions.length"
            class="dev-rail-item muted"
          >
            {{ m.side.noQuestions(platform(mainPlatform)) }}
          </div>
          <QuestionCard
            v-for="question in questions"
            :key="question.id"
            class="dev-rail-item side-item"
            :question="question"
            show-ticket
            @sent="onSent"
          />
        </section>

        <section :aria-label="m.side.jobs">
          <div class="dev-rail-head">
            <h2>{{ m.side.jobs }}</h2>
            <span v-if="activity.data.value" class="flow">
              <StatusBadge
                v-if="jobCount.active"
                tone="run"
                :text="`▶ ${jobCount.active}`"
              />
              <StatusBadge
                v-if="jobCount.paused"
                tone="warn"
                :text="`⏸ ${jobCount.paused}`"
              />
              <StatusBadge
                v-if="jobCount.waiting"
                tone="wait"
                :text="`? ${jobCount.waiting}`"
              />
              <StatusBadge
                v-if="jobCount.failed"
                tone="bad"
                :text="`× ${jobCount.failed}`"
              />
            </span>
          </div>
          <div
            v-if="activity.error.value && activity.data.value"
            class="dev-stale"
            role="alert"
          >
            <span>{{
              m.side.jobsStale(clock(activity.loadedAt.value!, zone))
            }}</span>
            <span
              ><button
                type="button"
                class="button-link"
                @click="activity.refresh()"
              >
                {{ m.retry }}
              </button></span
            >
          </div>
          <div v-else-if="activity.error.value" class="dev-rail-item">
            <ErrorPanel
              :error="activity.error.value"
              @retry="activity.refresh()"
            />
          </div>
          <template v-if="!activity.data.value && activity.pending.value">
            <div v-for="n in 3" :key="n" class="dev-rail-item dev-sk-item">
              <span class="dev-sk dev-wp40" /><span
                class="dev-sk"
                :class="`dev-wp${skWidths[n]}`"
              />
            </div>
          </template>
          <div
            v-else-if="activity.data.value && !jobs.length"
            class="dev-rail-item muted"
          >
            {{ m.side.noJobs(activity.data.value.runners.length, freeSlots) }}
          </div>
          <NuxtLink
            v-for="job in jobs"
            :key="job.id"
            :to="`/jobs/${job.id}`"
            class="dev-rail-item dev-job"
          >
            <span class="dev-job-top">
              <span
                class="dot"
                :style="{ background: `var(--${runnerJobTone(job.status)})` }"
              />
              <span class="mono dev-strong">{{ shortJobId(job.id) }}</span>
              <span class="truncate grow small muted"
                >{{ job.label
                }}<template v-if="job.ticketId !== null">
                  · #{{ job.ticketId }}</template
                ></span
              >
              <StatusBadge
                :tone="runnerJobTone(job.status)"
                :text="m.jobStatus[job.status]"
              />
            </span>
            <span
              v-if="jobNote(job)"
              class="truncate small dev-indent"
              :class="{
                'text-warn':
                  staleMinutes(job, now) !== undefined || !!job.error,
              }"
              >{{ jobNote(job) }}</span
            >
            <span v-if="now" class="dev-meter dev-indent">
              <span class="dev-track"
                ><span
                  :style="{
                    width: jobRatio(job),
                    background: `var(--${runnerJobTone(job.status)})`,
                  }"
              /></span>
              {{ jobTime(job) }}
              <span class="grow" />
              {{ job.runnerId ?? '—' }}
            </span>
          </NuxtLink>
        </section>

        <section :aria-label="m.side.deliveries">
          <div class="dev-rail-head">
            <h2>{{ m.side.deliveries }}</h2>
            <StatusBadge
              v-if="activity.data.value"
              tone="warn"
              :text="String(deliveries.length)"
            />
          </div>
          <template v-if="!activity.data.value && activity.pending.value">
            <div v-for="n in 3" :key="n" class="dev-rail-item dev-sk-item">
              <span class="dev-sk dev-wp40" /><span
                class="dev-sk"
                :class="`dev-wp${skWidths[n]}`"
              />
            </div>
          </template>
          <div
            v-else-if="activity.data.value && !deliveries.length"
            class="dev-rail-item muted"
          >
            {{ m.side.deliveriesDone }}
          </div>
          <NuxtLink
            v-for="item in deliveries"
            :key="item.ticketId"
            :to="`/develop/${item.ticketId}`"
            class="dev-rail-item dev-job"
          >
            <span class="dev-job-top">
              <span class="mono muted">#{{ item.ticketId }}</span>
              <span class="truncate dev-title">{{ item.title }}</span>
            </span>
            <span class="small muted">
              <template v-if="item.deployed">
                {{ m.side.deployed }}
                <span class="mono fg">{{ shortSha(item.deployed.sha) }}</span>
                →
                <StatusBadge
                  tone="warn"
                  :text="
                    m.side.unverifiedFor(
                      duration(now - item.deployed.at, locale),
                    )
                  "
                />
              </template>
              <template v-else-if="item.merged">
                {{ m.side.merged }}
                <span class="mono fg">{{ shortSha(item.merged.sha) }}</span>
                · {{ dateTime(item.merged.at, zone, now) }} →
                <StatusBadge
                  tone="warn"
                  :text="
                    m.side.notDeployedFor(
                      duration(now - item.merged.at, locale),
                    )
                  "
                />
              </template>
            </span>
          </NuxtLink>
          <div
            v-if="overview.error.value && overview.data.value"
            class="dev-rail-item"
          >
            <button type="button" class="button-link" @click="refreshAll">
              {{ m.retry }}
            </button>
          </div>
        </section>
      </aside>
    </div>
  </div>
</template>
