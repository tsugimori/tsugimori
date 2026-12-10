<script setup lang="ts">
import type {
  DevelopActivity,
  DevelopJob,
  DevelopOverview,
  DevelopTicketStatus,
  DevelopTicketSummary,
} from '@tsugimori/plugin-sdk';

import { RefreshCw, TriangleAlert } from '@lucide/vue';

import {
  deliveryState,
  deliveryTone,
  jobTone,
  shortJobId,
  shortSha,
  staleMinutes,
  ticketStatusOrder,
  ticketTone,
} from '../../lib/status.ts';
import { ago, clock, dateTime, duration } from '../../lib/time.ts';

/** Done tickets shown before "Show all". */
const doneShown = 5;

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
const filters = computed(() => [
  {
    key: 'project',
    label: m.value.list.project,
    model: project,
    options: projectOptions.value,
  },
  {
    key: 'chat',
    label: m.value.list.chat,
    model: chat,
    options: chatOptions.value,
  },
  {
    key: 'runner',
    label: m.value.list.runner,
    model: runner,
    options: runnerOptions.value,
  },
]);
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
    ['running', 'queued', 'waiting_quota'].includes(status),
  ).length,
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
  <div class="develop-grid">
    <section class="stack" :aria-label="m.list.title">
      <div class="filters">
        <label v-for="filter in filters" :key="filter.key" class="field">
          <span class="muted small">{{ filter.label }}</span>
          <select v-model="filter.model.value">
            <option
              v-for="option in filter.options"
              :key="String(option.value)"
              :value="option.value"
            >
              {{ option.label }}
            </option>
          </select>
        </label>
        <span v-if="overview.data.value" class="count">{{
          m.list.count(filtered.length)
        }}</span>
      </div>

      <LoadingRows
        v-if="!overview.data.value && overview.pending.value"
        :rows="8"
        class="card"
      />
      <ErrorPanel
        v-else-if="!overview.data.value && overview.error.value"
        :error="overview.error.value"
        @retry="overview.refresh()"
      />
      <template v-else-if="overview.data.value">
        <div v-if="!overview.data.value.tickets.length" class="card">
          <div class="empty">
            <strong>{{ m.list.empty.title }}</strong>
            <p>{{ m.list.empty.body }}</p>
            <div class="actions center">
              <Button
                v-if="mainChatUrl"
                as="a"
                :href="mainChatUrl"
                target="_blank"
                rel="noopener noreferrer"
                size="small"
                :label="m.list.empty.open(platform(mainPlatform))"
              />
            </div>
          </div>
        </div>
        <div v-else-if="!filtered.length" class="card">
          <div class="empty">
            <strong>{{ m.list.noMatch(filterText) }}</strong>
            <div class="actions center">
              <Button
                size="small"
                outlined
                :label="m.list.clearFilters"
                @click="clearFilters"
              />
            </div>
          </div>
        </div>
        <div
          v-for="group in groups"
          :key="group.status"
          class="card"
          :aria-label="statusText(group.status)"
        >
          <div class="group-head">
            <StatusBadge
              :tone="ticketTone(group.status)"
              :text="statusText(group.status)"
            />
            <span class="muted">{{ group.tickets.length }}</span>
          </div>
          <div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  <th class="col-num">{{ m.list.columns.id }}</th>
                  <th>{{ m.list.columns.title }}</th>
                  <th class="hide-phone">{{ m.list.columns.status }}</th>
                  <th>{{ m.list.columns.questions }}</th>
                  <th>{{ m.list.columns.jobs }}</th>
                  <th class="hide-phone">{{ m.list.columns.delivery }}</th>
                  <th class="hide-phone">{{ m.list.columns.updated }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="ticket in group.shown" :key="ticket.id">
                  <td>
                    <NuxtLink :to="`/develop/${ticket.id}`" class="id"
                      >#{{ ticket.id }}</NuxtLink
                    >
                  </td>
                  <td>
                    <NuxtLink
                      :to="`/develop/${ticket.id}`"
                      class="ticket-title wrap-any"
                      >{{ ticket.title }}</NuxtLink
                    >
                    <div v-if="sub(ticket).length" class="ticket-sub">
                      {{ sub(ticket).join(' · ') }}
                    </div>
                  </td>
                  <td class="hide-phone">
                    <StatusBadge
                      :tone="ticketTone(ticket.status)"
                      :text="statusText(ticket.status)"
                    />
                  </td>
                  <td>
                    <span v-if="ticket.openQuestions" class="badge tone-primary"
                      >? {{ ticket.openQuestions }}</span
                    >
                  </td>
                  <td>
                    <span class="flow">
                      <span v-if="ticket.jobCounts.active" class="text-run"
                        >▶ {{ ticket.jobCounts.active }}</span
                      >
                      <span v-if="ticket.jobCounts.failed" class="text-bad"
                        >× {{ ticket.jobCounts.failed }}</span
                      >
                      <a
                        v-if="ticket.pr"
                        :href="ticket.pr.url"
                        target="_blank"
                        rel="noopener noreferrer"
                        class="mono small"
                        >PR
                        {{ ticket.pr.number ? `#${ticket.pr.number}` : '' }}</a
                      >
                    </span>
                  </td>
                  <td class="hide-phone">
                    <span
                      v-if="ticket.delivery.merged || ticket.delivery.deployed"
                      class="flow"
                    >
                      <span class="sha">{{
                        shortSha(
                          (ticket.delivery.merged ?? ticket.delivery.deployed)!
                            .sha,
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
                    </span>
                  </td>
                  <td class="hide-phone muted small">
                    <span
                      v-if="now"
                      :title="dateTime(ticket.updatedAt, zone)"
                      >{{ ago(ticket.updatedAt, now, locale) }}</span
                    >
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <div
            v-if="group.status === 'done' && group.tickets.length > doneShown"
            class="card-body"
          >
            <Button
              size="small"
              text
              :label="
                showAllDone
                  ? m.list.showFewer
                  : m.list.showAll(group.tickets.length)
              "
              @click="showAllDone = !showAllDone"
            />
          </div>
        </div>

        <div v-if="overview.data.value.unticketedJobs.length" class="card">
          <div class="card-head">
            <h2>{{ m.list.loose.title }}</h2>
            <span class="aside">{{
              overview.data.value.unticketedJobs.length
            }}</span>
          </div>
          <div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  <th>{{ m.list.loose.job }}</th>
                  <th>{{ m.list.loose.status }}</th>
                  <th class="hide-phone">{{ m.list.loose.runner }}</th>
                  <th class="hide-phone">{{ m.list.loose.total }}</th>
                  <th>{{ m.list.loose.ended }}</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="job in overview.data.value.unticketedJobs"
                  :key="job.id"
                >
                  <td>
                    <div class="id">{{ shortJobId(job.id) }}</div>
                    <div class="small muted wrap-any">{{ job.label }}</div>
                  </td>
                  <td>
                    <StatusBadge
                      :tone="jobTone(job.status)"
                      :text="m.jobStatus[job.status]"
                    />
                  </td>
                  <td class="hide-phone mono small">
                    {{ job.runnerId ?? '—' }}
                  </td>
                  <td class="hide-phone small">
                    {{ duration(job.activeMs, locale) }}
                  </td>
                  <td class="small muted">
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
        </div>
      </template>
    </section>

    <aside class="side">
      <section class="card" :aria-label="m.side.yourTurn">
        <div class="card-head">
          <h2>
            {{ m.side.yourTurn }}
            <span class="text-primary">{{ questions.length }}</span>
          </h2>
          <span v-if="oldestWait" class="aside">{{
            m.side.oldest(oldestWait)
          }}</span>
        </div>
        <div v-if="sentNote" class="card-body sent-state" role="status">
          ✓ {{ m.sentItem(sentNote) }}
        </div>
        <LoadingRows
          v-if="!activity.data.value && activity.pending.value"
          :rows="3"
        />
        <div
          v-else-if="activity.data.value && !questions.length"
          class="card-body muted"
        >
          {{ m.side.noQuestions(platform(mainPlatform)) }}
        </div>
        <QuestionCard
          v-for="question in questions"
          :key="question.id"
          class="side-item"
          :question="question"
          show-ticket
          @sent="onSent"
        />
      </section>

      <section class="card" :aria-label="m.side.jobs">
        <div class="card-head">
          <h2>{{ m.side.jobs }}</h2>
          <span class="flow small">
            <span class="text-run">▶ {{ jobCount.active }}</span>
            <span class="text-primary">? {{ jobCount.waiting }}</span>
            <span class="text-bad">× {{ jobCount.failed }}</span>
          </span>
        </div>
        <div
          v-if="activity.error.value && activity.data.value"
          class="card-body"
        >
          <div class="notice warn" role="alert">
            <TriangleAlert :size="16" aria-hidden="true" />
            <div class="grow">
              {{ m.side.jobsStale(clock(activity.loadedAt.value!, zone)) }}
            </div>
            <Button
              size="small"
              text
              :aria-label="m.retry"
              @click="activity.refresh()"
              ><RefreshCw :size="14" aria-hidden="true" />{{ m.retry }}</Button
            >
          </div>
        </div>
        <ErrorPanel
          v-else-if="activity.error.value"
          :error="activity.error.value"
          @retry="activity.refresh()"
        />
        <LoadingRows
          v-if="!activity.data.value && activity.pending.value"
          :rows="3"
        />
        <div
          v-else-if="activity.data.value && !jobs.length"
          class="card-body muted"
        >
          {{ m.side.noJobs(activity.data.value.runners.length, freeSlots) }}
        </div>
        <div v-for="job in jobs" :key="job.id" class="side-item">
          <div class="meta">
            <span class="id">{{ shortJobId(job.id) }}</span>
            <StatusBadge
              :tone="jobTone(job.status)"
              :text="m.jobStatus[job.status]"
            />
            <span class="mono">{{ job.runnerId ?? '—' }}</span>
            <span v-if="now"
              >· {{ ago(job.endedAt ?? job.startedAt, now, locale) }}</span
            >
          </div>
          <div class="wrap-any">
            {{ job.label }}
            <NuxtLink
              v-if="job.ticketId !== null"
              :to="`/develop/${job.ticketId}`"
              >· #{{ job.ticketId }}</NuxtLink
            >
          </div>
          <div
            v-if="jobNote(job)"
            class="small wrap-any"
            :class="
              staleMinutes(job, now) !== undefined || job.error
                ? 'text-warn'
                : 'muted'
            "
          >
            {{ jobNote(job) }}
          </div>
        </div>
      </section>

      <section class="card" :aria-label="m.side.deliveries">
        <div class="card-head">
          <h2>
            {{ m.side.deliveries }}
            <span class="text-warn">{{ deliveries.length }}</span>
          </h2>
        </div>
        <div
          v-if="activity.data.value && !deliveries.length"
          class="card-body muted"
        >
          {{ m.side.deliveriesDone }}
        </div>
        <div v-for="item in deliveries" :key="item.ticketId" class="side-item">
          <div class="wrap-any">
            <NuxtLink :to="`/develop/${item.ticketId}`" class="id"
              >#{{ item.ticketId }}</NuxtLink
            >
            {{ item.title }}
          </div>
          <div class="meta">
            <template v-if="item.deployed">
              {{ m.side.deployed }}
              <span class="sha">{{ shortSha(item.deployed.sha) }}</span>
              →
              <StatusBadge
                tone="warn"
                :text="
                  m.side.unverifiedFor(duration(now - item.deployed.at, locale))
                "
              />
            </template>
            <template v-else-if="item.merged">
              {{ m.side.merged }}
              <span class="sha">{{ shortSha(item.merged.sha) }}</span>
              · {{ dateTime(item.merged.at, zone, now) }} →
              <StatusBadge
                tone="warn"
                :text="
                  m.side.notDeployedFor(duration(now - item.merged.at, locale))
                "
              />
            </template>
          </div>
        </div>
      </section>
      <Button
        v-if="overview.error.value && overview.data.value"
        size="small"
        text
        :label="m.retry"
        @click="refreshAll"
      />
    </aside>
  </div>
</template>
