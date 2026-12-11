<script setup lang="ts">
import type {
  DevelopArtifact,
  DevelopRunner,
  DevelopTicketDetail,
} from '@tsugimori/plugin-sdk';

import {
  Check,
  Circle,
  LoaderCircle,
  Maximize2,
  Play,
  RefreshCw,
  SkipForward,
  TriangleAlert,
} from '@lucide/vue';

import { hunks, lineDiff } from '../../lib/diff.ts';
import { requirementsOpening } from '../../lib/requirements.ts';
import { runnerJobTone } from '../../lib/jobs.ts';
import { shortJobId, shortSha, ticketTone } from '../../lib/status.ts';
import { clock, dateTime, duration } from '../../lib/time.ts';

type Tab =
  'conversation' | 'requirements' | 'decisions' | 'plan' | 'jobs' | 'timeline';

const route = useRoute();
const id = computed(() => Number(route.params.id));
const { locale, m, now, owner, platform, zone } = useConsole();
const page = useApi<{ ticket: DevelopTicketDetail }>(() =>
  Number.isSafeInteger(id.value) && id.value > 0
    ? `/api/develop/ticket?id=${id.value}`
    : undefined,
);
const runners = useApi<DevelopRunner[]>(() => '/api/runners');
const ticket = computed(() => page.data.value?.ticket);
useHead({
  title: () =>
    ticket.value ? `#${ticket.value.id} ${ticket.value.title}` : `#${id.value}`,
});

const missing = computed(() => {
  const error = page.error.value;
  if (!Number.isSafeInteger(id.value) || id.value <= 0)
    return { latestId: null };
  if (error?.status !== 404) return;
  return ((error.body as { missing?: { latestId: number | null } } | null)
    ?.missing ?? { latestId: null }) as { latestId: number | null };
});

const tab = ref<Tab>('conversation');
const activeStatuses = ['queued', 'running', 'waiting_input', 'waiting_quota'];
const failedStatuses = ['failed', 'timed_out', 'interrupted'];

const chatPlatform = computed(() => ticket.value?.chat?.platformName ?? null);
const chatUrl = computed(() => ticket.value?.chat?.url ?? null);

/* Questions */
const openQuestions = computed(
  () => ticket.value?.questions.filter(({ status }) => status === 'open') ?? [],
);
const answered = computed(
  () => ticket.value?.questions.filter(({ status }) => status !== 'open') ?? [],
);
const jobQuestions = computed(
  () => ticket.value?.jobs.filter(({ question }) => question) ?? [],
);
const answeredSummary = computed(() =>
  answered.value
    .map(({ n, status }) => `Q${n} ${m.value.questionStatus[status]}`)
    .join(locale.value === 'zh-TW' ? '、' : ', '),
);

/** The last answer sent from this page, shown after it leaves the list. */
const sentNote = ref<string>();
function onSent(item: string) {
  sentNote.value = item;
  void page.refresh();
}

/* Delivery progress */
const requirements = computed(
  () =>
    ticket.value?.artifacts
      .filter(({ kind }) => kind === 'requirements')
      .at(-1) ?? null,
);
const counts = computed(() => {
  const jobs = ticket.value?.jobs ?? [];
  return {
    total: jobs.length,
    active: jobs.filter(({ status }) =>
      ['queued', 'running', 'waiting_quota'].includes(status),
    ).length,
    waiting: jobs.filter(({ status }) => status === 'waiting_input').length,
    failed: jobs.filter(({ status }) => failedStatuses.includes(status)).length,
  };
});
/** Widths of the loading placeholders. */
const skWidths = [62, 48, 71, 55, 40, 66];
const steps = computed(() => {
  const value = ticket.value;
  if (!value) return [];
  const { merged, deployed } = value.delivery;
  const t = m.value.ticket;
  return [
    {
      name: t.steps.requirements,
      state: requirements.value ? 'done' : '',
      text: requirements.value
        ? `v${requirements.value.version} · ${dateTime(requirements.value.createdAt, zone.value, now.value)}`
        : t.noRequirements,
    },
    {
      name: t.steps.implementation,
      state: !counts.value.total
        ? ''
        : counts.value.active || counts.value.waiting
          ? 'active'
          : 'done',
      text: counts.value.total
        ? t.jobCounts(
            counts.value.active,
            counts.value.waiting,
            counts.value.failed,
          )
        : t.notDispatched,
    },
    {
      name: t.steps.merge,
      state: merged ? 'done' : '',
      text: merged
        ? shortSha(merged.sha)
        : value.pr
          ? t.notMergedPr(value.pr.number ? `#${value.pr.number}` : '')
          : t.notMerged,
    },
    {
      name: t.steps.deploy,
      state: deployed ? 'done' : '',
      text: deployed ? shortSha(deployed.sha) : t.notDeployed,
    },
    {
      name: t.steps.verify,
      state: deployed ? (value.status === 'done' ? 'done' : 'waiting') : '',
      text: deployed
        ? value.status === 'done'
          ? t.verified
          : t.awaiting(duration(now.value - deployed.at, locale.value))
        : '—',
    },
  ];
});

/* Runners */
const runnerList = computed(() => runners.data.value ?? []);
const offlineJobs = computed(() =>
  (ticket.value?.jobs ?? []).flatMap((job) => {
    const runner = runnerList.value.find(
      ({ id: name }) => name === job.runnerId,
    );
    if (!activeStatuses.includes(job.status) || !runner || runner.connected)
      return [];
    const at = job.lastProgress?.at ?? runner.offlineSince;
    return [{ runner: runner.id, at }];
  }),
);
const revisions = computed(
  () =>
    new Set(
      runnerList.value
        .filter(({ revision }) => revision)
        .map(({ revision }) => revision),
    ),
);

/* Documents */
const kindOrder = [
  'requirements',
  'design',
  'note',
  'test_report',
  'deploy_record',
];
const kinds = computed(() => {
  const present = [
    ...new Set((ticket.value?.artifacts ?? []).map(({ kind }) => kind)),
  ];
  return present.sort(
    (a, b) =>
      (kindOrder.indexOf(a) + 1 || 99) - (kindOrder.indexOf(b) + 1 || 99),
  );
});
const kind = ref<string>();
const currentKind = computed(() => kind.value ?? kinds.value[0]);
const versions = computed(() =>
  (ticket.value?.artifacts ?? [])
    .filter((artifact) => artifact.kind === currentKind.value)
    .sort((a, b) => b.version - a.version),
);
const version = ref<number>();
const artifact = computed(
  () =>
    versions.value.find((item) => item.version === version.value) ??
    versions.value[0],
);
const versionOptions = computed(() =>
  versions.value.map((item) => ({
    label: `v${item.version} · ${dateTime(item.createdAt, zone.value, now.value)}`,
    value: item.version,
  })),
);
const comparing = ref(false);
const previous = computed(() =>
  artifact.value
    ? versions.value.find((item) => item.version < artifact.value!.version)
    : undefined,
);
watch(currentKind, () => {
  version.value = undefined;
  comparing.value = false;
});
const split = (item: DevelopArtifact | undefined) =>
  requirementsOpening(item?.body ?? '');
const opening = computed(() =>
  artifact.value?.kind === 'requirements'
    ? split(artifact.value)
    : { opening: [], body: artifact.value?.body ?? '' },
);
const comparison = computed(() => {
  if (!comparing.value || !artifact.value || !previous.value) return;
  const before = split(previous.value);
  const after = split(artifact.value);
  const line = ({ label, text }: { label: string; text: string }) =>
    `${label}: ${text}`;
  return {
    opening: lineDiff(before.opening.map(line), after.opening.map(line)).filter(
      ({ kind: change }) => change !== 'same',
    ),
    body: hunks(lineDiff(before.body.split('\n'), after.body.split('\n'))),
  };
});

/* Jobs */
const reportJob = ref<string>();
const report = computed(
  () => ticket.value?.jobs.find((job) => job.id === reportJob.value)?.report,
);
const reportDialog = useTemplateRef<HTMLDialogElement>('reportDialog');
watch(reportJob, async (job) => {
  await nextTick();
  if (job && !reportDialog.value?.open) reportDialog.value?.showModal();
});

/* Conversation */
const draft = ref('');
const message = useWrite(() => {
  draft.value = '';
  message.sent.value = false;
  void page.refresh();
});
function sendMessage() {
  void message.send('/api/develop/message', {
    ticketId: id.value,
    text: draft.value.trim(),
  });
}

const tabs = computed(() => {
  const value = ticket.value;
  const t = m.value.ticket.tabs;
  return [
    {
      key: 'conversation' as const,
      label: t.conversation,
      n: value?.messages.length ?? 0,
    },
    {
      key: 'requirements' as const,
      label: t.requirements(requirements.value?.version ?? null),
      n: null,
    },
    {
      key: 'decisions' as const,
      label: t.decisions,
      n: value?.decisions.length ?? 0,
    },
    { key: 'plan' as const, label: t.plan, n: value?.plan.length ?? 0 },
    { key: 'jobs' as const, label: t.jobs, n: value?.jobs.length ?? 0 },
    {
      key: 'timeline' as const,
      label: t.timeline,
      n: value?.events.length ?? 0,
    },
  ];
});
const openReviews = computed(
  () => ticket.value?.reviews.filter(({ handledBy }) => !handledBy).length ?? 0,
);
const planIcon = (status: string) =>
  status === 'done'
    ? Check
    : status === 'doing'
      ? LoaderCircle
      : status === 'skipped'
        ? SkipForward
        : Circle;
const initial = (name: string) => [...name.trim()][0]?.toUpperCase() ?? '?';
</script>

<template>
  <div class="dev-ticket">
    <nav class="crumbs" aria-label="breadcrumb">
      <NuxtLink to="/develop">{{ m.ticket.crumbs }}</NuxtLink> / #{{ id }}
    </nav>

    <div v-if="missing" class="dev-missing">
      <span class="mono dev-missing-id">#{{ id }}</span>
      <h1>{{ m.ticket.notFoundTitle(id) }}</h1>
      <p>{{ m.ticket.notFound(missing.latestId) }}</p>
      <div class="row">
        <Button as="router-link" to="/develop" :label="m.ticket.backToList" />
        <Button
          v-if="missing.latestId"
          as="router-link"
          :to="`/develop/${missing.latestId}`"
          severity="secondary"
          outlined
          :label="m.ticket.openLatest(missing.latestId)"
        />
      </div>
    </div>
    <ErrorPanel
      v-else-if="!ticket && page.error.value"
      :error="page.error.value"
      @retry="page.refresh()"
    />
    <div
      v-else-if="!ticket"
      class="dev-ticket-loading"
      role="status"
      :aria-label="m.loading"
    >
      <div class="row">
        <span class="dev-sk dev-w44 dev-h18" />
        <span class="dev-sk dev-w320 dev-h20" />
        <span class="dev-sk dev-w52 dev-h20" />
      </div>
      <span class="dev-sk dev-w420 dev-wfit" />
      <div class="dev-sk-steps">
        <div v-for="n in 5" :key="n">
          <span class="dev-sk dev-wp40" />
          <span class="dev-sk" :class="`dev-wp${skWidths[n]}`" />
        </div>
      </div>
      <div class="card dev-sk-card">
        <span class="dev-sk dev-w120 dev-h16" />
        <span class="dev-sk dev-wp70" />
        <span class="dev-sk dev-wp55" />
      </div>
      <div class="card">
        <div class="dev-sk-tabs">
          <span v-for="n in 5" :key="n" class="dev-sk dev-w48" />
        </div>
        <div v-for="n in 5" :key="n" class="dev-sk-line">
          <span class="dev-sk dev-w52" />
          <span class="dev-sk" :class="`dev-wp${skWidths[n]}`" />
          <span class="grow" />
          <span class="dev-sk dev-w80" />
        </div>
      </div>
    </div>

    <template v-else>
      <header class="dev-ticket-head">
        <div class="title-row dev-ticket-title">
          <span class="mono muted">#{{ ticket.id }}</span>
          <h1>{{ ticket.title }}</h1>
          <StatusBadge
            :tone="ticketTone(ticket.status)"
            :text="m.ticketStatus[ticket.status]"
          />
          <NuxtLink
            v-if="ticket.mergedInto"
            :to="`/develop/${ticket.mergedInto}`"
            >{{ m.ticket.mergedInto(ticket.mergedInto) }}</NuxtLink
          >
        </div>
        <div class="meta-line small">
          <span>{{ m.kind[ticket.kind] }}</span>
          <span v-if="ticket.project">· {{ ticket.project }}</span>
          <span v-if="ticket.chat"
            >·
            <a
              v-if="ticket.chat.url"
              :href="ticket.chat.url"
              target="_blank"
              rel="noopener noreferrer"
              >{{ ticket.chat.title }}</a><template v-else>{{
              ticket.chat.title
            }}</template></span
          >
          <span v-if="ticket.parent"
            >·
            <NuxtLink :to="`/develop/${ticket.parent.id}`">{{
              m.ticket.parent(ticket.parent.id)
            }}</NuxtLink></span
          >
          <span v-for="child in ticket.children" :key="child.id"
            >·
            <NuxtLink :to="`/develop/${child.id}`">{{
              m.ticket.child(child.id)
            }}</NuxtLink></span
          >
          <span
            >·
            {{ m.ticket.opened(dateTime(ticket.createdAt, zone, now)) }}</span
          >
          <span
            >·
            {{ m.ticket.updated(dateTime(ticket.updatedAt, zone, now)) }}</span
          >
        </div>

        <ol class="dev-steps" :aria-label="m.ticket.progress">
          <li v-for="step in steps" :key="step.name" :class="step.state">
            <span class="name"
              ><template v-if="step.state === 'done'">✓ </template
              ><template v-else-if="step.state">● </template
              >{{ step.name }}</span
            >
            <span class="value">{{ step.text }}</span>
          </li>
        </ol>
      </header>

      <div
        v-for="item in offlineJobs.slice(0, 1)"
        :key="item.runner"
        class="notice warn dev-banner"
        role="alert"
      >
        <TriangleAlert :size="16" aria-hidden="true" />
        <div class="grow">
          {{
            m.ticket.offlineBanner(
              item.runner,
              item.at ? clock(item.at, zone) : '—',
            )
          }}
        </div>
        <Button
          size="small"
          severity="secondary"
          outlined
          @click="(page.refresh(), runners.refresh())"
          ><RefreshCw :size="14" aria-hidden="true" />{{ m.retry }}</Button
        >
      </div>
      <div
        v-if="runners.error.value"
        class="notice warn dev-banner"
        role="status"
      >
        <TriangleAlert :size="16" aria-hidden="true" />
        <div class="grow">{{ m.ticket.partial }}</div>
        <Button
          size="small"
          severity="secondary"
          outlined
          @click="runners.refresh()"
          ><RefreshCw :size="14" aria-hidden="true" />{{ m.retry }}</Button
        >
      </div>

      <div
        v-if="!openQuestions.length && !jobQuestions.length && !sentNote"
        class="dev-none"
      >
        <span class="text-ok" aria-hidden="true">✓</span
        >{{ m.ticket.noWaiting }}
      </div>
      <section v-else class="card dev-ask" :aria-label="m.ticket.waiting">
        <div class="card-head">
          <h2>{{ m.ticket.waiting }}</h2>
          <span class="dev-pill">{{
            openQuestions.length + jobQuestions.length
          }}</span>
          <span v-if="answered.length" class="small muted">{{
            m.ticket.answeredSummary(answered.length, answeredSummary)
          }}</span>
        </div>
        <div v-if="sentNote" class="card-body sent-state" role="status">
          ✓ {{ m.sentItem(sentNote) }}
        </div>
        <QuestionCard
          v-for="question in openQuestions"
          :key="question.id"
          class="side-item"
          :question="question"
          viewer-hint
          @sent="onSent"
        />
        <JobQuestionCard
          v-for="job in jobQuestions"
          :key="job.id"
          class="side-item"
          :job="job"
          :fallback-link="chatUrl"
          :fallback-platform="chatPlatform"
          @sent="onSent"
        />
      </section>

      <div class="ticket-grid">
        <div class="stack">
          <section class="card">
            <div class="tabs" role="tablist">
              <button
                v-for="item in tabs"
                :key="item.key"
                type="button"
                role="tab"
                :aria-selected="tab === item.key"
                @click="tab = item.key"
              >
                {{ item.label
                }}<span v-if="item.n !== null" class="n">{{ item.n }}</span>
              </button>
            </div>

            <div v-if="tab === 'conversation'" role="tabpanel">
              <div v-if="!ticket.messages.length" class="empty">
                {{ m.ticket.conversationEmpty }}
              </div>
              <div
                v-for="item in ticket.messages"
                :key="item.seq"
                class="message"
              >
                <span
                  class="avatar"
                  :class="{ bot: item.direction === 'outbound' }"
                  aria-hidden="true"
                  >{{ initial(item.name) }}</span
                >
                <div class="grow">
                  <div class="row small">
                    <strong>{{ item.name }}</strong>
                    <span class="muted">{{
                      dateTime(item.at, zone, now)
                    }}</span>
                    <StatusBadge
                      v-if="item.source === 'web'"
                      tone="primary"
                      :text="m.ticket.web"
                    />
                  </div>
                  <MarkdownText :text="item.text" />
                </div>
              </div>
              <div v-if="owner" class="composer">
                <Textarea
                  v-model="draft"
                  rows="3"
                  auto-resize
                  :placeholder="m.ticket.composerPlaceholder"
                  :aria-label="m.ticket.composerPlaceholder"
                />
                <div class="row">
                  <span class="muted small grow">{{
                    m.ticket.composerHint
                  }}</span>
                  <Button
                    size="small"
                    :label="message.sending.value ? m.sending : m.send"
                    :disabled="message.sending.value || !draft.trim()"
                    @click="sendMessage"
                  />
                </div>
                <div
                  v-if="message.failure.value"
                  class="write-error"
                  role="alert"
                >
                  {{ message.failure.value }}
                </div>
              </div>
              <div v-else class="composer">
                <div class="row">
                  <span class="muted grow">{{
                    m.ticket.viewerConversation(platform(chatPlatform))
                  }}</span>
                  <OpenPlatform :url="chatUrl" :platform="chatPlatform" />
                </div>
              </div>
            </div>

            <div v-else-if="tab === 'requirements'" role="tabpanel">
              <div v-if="!kinds.length" class="empty">
                {{ m.ticket.noArtifacts }}
              </div>
              <template v-else>
                <div class="subtabs">
                  <button
                    v-for="item in kinds"
                    :key="item"
                    type="button"
                    :aria-pressed="currentKind === item"
                    @click="kind = item"
                  >
                    {{ m.ticket.artifactKinds[item] ?? item }}
                    {{
                      ticket.artifacts.filter((entry) => entry.kind === item)
                        .length
                    }}
                  </button>
                </div>
                <div class="card-body stack">
                  <div class="row">
                    <label class="field">
                      <span class="muted small">{{ m.ticket.version }}</span>
                      <select
                        :value="artifact?.version"
                        @change="
                          version = Number(
                            ($event.target as HTMLSelectElement).value,
                          )
                        "
                      >
                        <option
                          v-for="option in versionOptions"
                          :key="option.value"
                          :value="option.value"
                        >
                          {{ option.label }}
                        </option>
                      </select>
                    </label>
                    <Button
                      size="small"
                      outlined
                      severity="secondary"
                      :disabled="!previous"
                      :title="previous ? undefined : m.ticket.compareHint"
                      :label="
                        comparing ? m.ticket.hideCompare : m.ticket.compare
                      "
                      @click="comparing = !comparing"
                    />
                    <span v-if="!previous" class="muted small">{{
                      m.ticket.compareHint
                    }}</span>
                  </div>
                  <div v-if="comparison" class="card">
                    <div class="card-head">
                      <h3>
                        v{{ previous!.version }} → v{{ artifact!.version }}
                      </h3>
                    </div>
                    <div
                      v-for="(line, index) in comparison.opening"
                      :key="index"
                      class="diff-line"
                      :class="line.kind"
                    >
                      {{ line.kind === 'add' ? '+' : '−' }} {{ line.text }}
                    </div>
                    <details class="card-body">
                      <summary class="muted small">
                        {{
                          comparison.body.length
                            ? m.ticket.bodyChanges(comparison.body.length)
                            : m.ticket.noBodyChanges
                        }}
                      </summary>
                      <div
                        v-for="(hunk, index) in comparison.body"
                        :key="index"
                        class="mt"
                      >
                        <div
                          v-for="(line, row) in hunk"
                          :key="row"
                          class="diff-line"
                          :class="line.kind"
                        >
                          {{ line.kind === 'add' ? '+' : '−' }} {{ line.text }}
                        </div>
                      </div>
                    </details>
                  </div>
                  <h3 class="wrap-any">{{ artifact?.title }}</h3>
                  <dl v-if="opening.opening.length" class="opening">
                    <template v-for="item in opening.opening" :key="item.label">
                      <dt>{{ item.label }}</dt>
                      <dd><MarkdownText :text="item.text" /></dd>
                    </template>
                  </dl>
                  <MarkdownText :text="opening.body" />
                </div>
              </template>
            </div>

            <div v-else-if="tab === 'decisions'" role="tabpanel">
              <div v-if="!ticket.decisions.length" class="empty">
                {{ m.ticket.decisions.empty }}
              </div>
              <div v-else class="table-scroll">
                <table class="data-table">
                  <thead>
                    <tr>
                      <th>{{ m.ticket.decisions.id }}</th>
                      <th>{{ m.ticket.decisions.time }}</th>
                      <th>{{ m.ticket.decisions.text }}</th>
                      <th>{{ m.ticket.decisions.by }}</th>
                      <th>{{ m.ticket.decisions.override }}</th>
                      <th>{{ m.ticket.decisions.reviews }}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="decision in ticket.decisions" :key="decision.id">
                      <td class="id">D{{ decision.id }}</td>
                      <td class="small muted">
                        {{ dateTime(decision.at, zone, now) }}
                      </td>
                      <td :class="{ struck: decision.overriddenBy }">
                        <MarkdownText :text="decision.text" />
                        <div
                          v-if="decision.questions.length"
                          class="small muted"
                        >
                          {{ decision.questions.join(', ') }}
                        </div>
                      </td>
                      <td>
                        <StatusBadge
                          :tone="decision.autonomous ? 'neutral' : 'primary'"
                          :text="
                            decision.autonomous
                              ? m.ticket.decisions.bot
                              : m.ticket.decisions.owner
                          "
                        />
                      </td>
                      <td class="small">
                        <span v-if="decision.overriddenBy" class="text-warn">{{
                          m.ticket.decisions.overriddenBy(
                            decision.overriddenBy.by,
                          )
                        }}</span>
                        <span v-else-if="decision.overrides !== null">{{
                          m.ticket.decisions.overrides(decision.overrides)
                        }}</span>
                      </td>
                      <td class="mono small">
                        {{ decision.handles.join(', ') }}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>

            <div v-else-if="tab === 'plan'" role="tabpanel">
              <div v-if="!ticket.plan.length" class="empty">
                {{ m.ticket.planEmpty }}
              </div>
              <div
                v-for="item in ticket.plan"
                :key="item.position"
                class="plan-item"
              >
                <component
                  :is="planIcon(item.status)"
                  :size="16"
                  :class="{
                    'text-ok': item.status === 'done',
                    'text-run': item.status === 'doing',
                    muted:
                      item.status === 'pending' || item.status === 'skipped',
                  }"
                  :aria-label="m.ticket.planStatus[item.status] ?? item.status"
                />
                <span
                  class="grow wrap-any"
                  :class="{ struck: item.status === 'skipped' }"
                  >{{ item.text }}</span
                >
              </div>
            </div>

            <div v-else-if="tab === 'jobs'" role="tabpanel">
              <div
                v-if="!ticket.jobs.length && ticket.status === 'discussing'"
                class="dev-empty dev-jobs-empty"
              >
                <Play :size="32" class="empty-icon" aria-hidden="true" />
                <strong>{{ m.ticket.notDispatchedTitle }}</strong>
                <p>{{ m.ticket.newTicket }}</p>
              </div>
              <div v-else-if="!ticket.jobs.length" class="empty">
                {{ m.ticket.jobs.empty }}
              </div>
              <details v-for="job in ticket.jobs" :key="job.id" class="job">
                <summary>
                  <span class="id">{{ shortJobId(job.id) }}</span>
                  <StatusBadge
                    :tone="runnerJobTone(job.status)"
                    :text="m.jobStatus[job.status]"
                  />
                  <span class="grow wrap-any">{{ job.label }}</span>
                  <span class="muted small">{{
                    duration(job.activeMs, locale)
                  }}</span>
                </summary>
                <div class="job-body">
                  <dl class="kv">
                    <dt>{{ m.ticket.jobs.runner }}</dt>
                    <dd class="mono">{{ job.runnerId ?? '—' }}</dd>
                    <dt>{{ m.ticket.jobs.branch }}</dt>
                    <dd class="mono">{{ job.branch ?? '—' }}</dd>
                    <dt>{{ m.ticket.jobs.commit }}</dt>
                    <dd>
                      <span
                        v-if="job.delivery?.sha ?? job.headSha"
                        class="sha"
                        >{{ job.delivery?.sha ?? job.headSha }}</span><template
                        v-else
                        >—</template
                      >
                    </dd>
                    <dt>{{ m.ticket.jobs.pr }}</dt>
                    <dd>
                      <a
                        v-if="job.delivery?.url"
                        :href="job.delivery.url"
                        target="_blank"
                        rel="noopener noreferrer"
                        >{{ job.delivery.url }}</a
                      >
                      <a
                        v-else-if="job.delivery?.compareUrl"
                        :href="job.delivery.compareUrl"
                        target="_blank"
                        rel="noopener noreferrer"
                        >{{ m.ticket.jobs.compare }}</a
                      >
                      <template v-else>—</template>
                    </dd>
                    <dt>{{ m.ticket.jobs.deliveryMode }}</dt>
                    <dd>
                      {{
                        job.delivery
                          ? (m.ticket.jobs.modes[job.delivery.mode] ??
                            job.delivery.mode)
                          : '—'
                      }}
                    </dd>
                    <dt>{{ m.ticket.jobs.time }}</dt>
                    <dd>
                      {{
                        duration((job.endedAt ?? now) - job.startedAt, locale)
                      }}
                      / {{ duration(job.activeMs, locale) }}
                    </dd>
                    <dt>{{ m.ticket.jobs.started }}</dt>
                    <dd>{{ dateTime(job.startedAt, zone, now) }}</dd>
                    <dt>{{ m.ticket.jobs.ended }}</dt>
                    <dd>
                      {{ job.endedAt ? dateTime(job.endedAt, zone, now) : '—' }}
                    </dd>
                    <template v-if="job.error">
                      <dt>{{ m.ticket.jobs.error }}</dt>
                      <dd class="text-bad">{{ job.error }}</dd>
                    </template>
                    <template v-if="job.delivery?.error">
                      <dt>{{ m.ticket.jobs.error }}</dt>
                      <dd class="text-bad mono small">
                        {{ job.delivery.error }}
                      </dd>
                    </template>
                  </dl>
                  <div v-if="job.progress.length">
                    <h3 class="small label">{{ m.ticket.jobs.progress }}</h3>
                    <ol class="kv">
                      <template
                        v-for="(line, index) in job.progress"
                        :key="index"
                      >
                        <dt class="mono small">{{ clock(line.at, zone) }}</dt>
                        <dd class="small">{{ line.text }}</dd>
                      </template>
                    </ol>
                  </div>
                  <div>
                    <div class="row">
                      <h3 class="small label grow">
                        {{ m.ticket.jobs.report }}
                      </h3>
                      <Button
                        v-if="job.report"
                        size="small"
                        text
                        :aria-label="m.ticket.jobs.fullscreen"
                        @click="reportJob = job.id"
                        ><Maximize2 :size="14" aria-hidden="true" />{{
                          m.ticket.jobs.fullscreen
                        }}</Button
                      >
                    </div>
                    <MarkdownText v-if="job.report" :text="job.report" />
                    <p v-else class="muted small">
                      {{ m.ticket.jobs.noReport }}
                    </p>
                  </div>
                </div>
              </details>
            </div>

            <div v-else role="tabpanel">
              <div v-if="!ticket.events.length" class="empty">
                {{ m.ticket.timelineEmpty }}
              </div>
              <div class="table-scroll">
                <table class="data-table">
                  <tbody>
                    <tr v-for="event in ticket.events" :key="event.seq">
                      <td class="small muted">
                        {{ dateTime(event.at, zone, now) }}
                      </td>
                      <td class="wrap-any">{{ event.text }}</td>
                      <td class="mono small muted hide-phone">
                        {{ event.kind }}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        </div>

        <aside class="dev-facts">
          <section class="card">
            <div class="card-head">
              <h2>{{ m.ticket.side.delivery }}</h2>
            </div>
            <div class="card-body">
              <dl class="kv">
                <dt>{{ m.ticket.side.mergeCommit }}</dt>
                <dd>
                  <span v-if="ticket.delivery.merged" class="sha">{{
                    ticket.delivery.merged.sha
                  }}</span><template v-else>—</template>
                </dd>
                <dt>{{ m.ticket.side.deployed }}</dt>
                <dd>
                  <span v-if="ticket.delivery.deployed" class="sha">{{
                    ticket.delivery.deployed.sha
                  }}</span><template v-else>—</template>
                </dd>
                <dt>{{ m.ticket.side.pr }}</dt>
                <dd>
                  <a
                    v-if="ticket.pr"
                    :href="ticket.pr.url"
                    target="_blank"
                    rel="noopener noreferrer"
                    >{{
                      ticket.pr.number ? `#${ticket.pr.number}` : ticket.pr.url
                    }}</a><template v-else>—</template>
                </dd>
              </dl>
            </div>
          </section>
          <section class="card">
            <div class="card-head">
              <h2>{{ m.ticket.side.runners }}</h2>
              <span v-if="revisions.size" class="aside">{{
                revisions.size > 1
                  ? m.ticket.side.revisionDiffers
                  : m.ticket.side.revisionMatch
              }}</span>
            </div>
            <div class="card-body stack">
              <span v-if="!runnerList.length" class="muted">{{
                m.runner.none
              }}</span>
              <div v-for="runner in runnerList" :key="runner.id" class="row">
                <span
                  class="runner-dot"
                  :class="runner.connected ? 'ok' : 'off'"
                  aria-hidden="true"
                />
                <span class="mono grow">{{ runner.id }}</span>
                <StatusBadge
                  v-if="!runner.connected"
                  tone="bad"
                  :text="m.runner.offline"
                />
                <span v-else-if="runner.max !== null" class="mono small">{{
                  m.runner.slots(runner.max - (runner.used ?? 0), runner.max)
                }}</span>
                <span v-if="runner.revision" class="sha">{{
                  shortSha(runner.revision)
                }}</span>
              </div>
            </div>
          </section>
          <details v-if="ticket.reviews.length" class="card">
            <summary class="card-head">
              <h2>
                {{ m.ticket.side.reviews(ticket.reviews.length, openReviews) }}
              </h2>
            </summary>
            <div
              v-for="finding in ticket.reviews"
              :key="finding.id"
              class="side-item"
            >
              <div class="meta">
                <span class="id">{{ finding.id }}</span>
                <StatusBadge
                  v-if="finding.blocking"
                  tone="bad"
                  :text="m.ticket.side.blocking"
                />
                <span v-if="finding.handledBy" class="text-ok">{{
                  m.ticket.side.handledBy(finding.handledBy)
                }}</span>
              </div>
              <div class="small wrap-any">{{ finding.problem }}</div>
            </div>
          </details>
        </aside>
      </div>

      <dialog
        ref="reportDialog"
        class="report-dialog card"
        :aria-label="m.ticket.jobs.report"
        @close="reportJob = undefined"
      >
        <div class="card-head">
          <h2>{{ m.ticket.jobs.report }}</h2>
          <Button
            class="aside"
            size="small"
            text
            :label="m.close"
            @click="reportDialog?.close()"
          />
        </div>
        <div class="card-body">
          <MarkdownText v-if="report" :text="report" />
        </div>
      </dialog>
    </template>
  </div>
</template>
