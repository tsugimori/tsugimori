<script setup lang="ts">
import type { DevelopJobPage, JobStatus } from '@tsugimori/plugin-sdk';

import { FileText, Lock, Pause } from '@lucide/vue';

import {
  jobReason,
  limitText,
  questionLine,
  runnerJobTone,
} from '../../lib/jobs.ts';
import { activeJobStatuses, shortJobId, shortSha } from '../../lib/status.ts';
import {
  clock,
  dateTime,
  duration,
  monthDay,
  shortTime,
} from '../../lib/time.ts';

const route = useRoute();
const { locale, m, now, owner, zone } = useConsole();
const id = computed(() => String(route.params.id ?? ''));
const page = useApi<{ job: DevelopJobPage }>(
  () => `/api/job?id=${encodeURIComponent(id.value)}`,
);
const job = computed(() => page.data.value?.job);
useHead({
  title: () =>
    job.value
      ? `${job.value.label} · ${m.value.job.crumbs}`
      : m.value.job.crumbs,
});

const active = computed(
  () => !!job.value && activeJobStatuses.includes(job.value.status),
);
const at = (time: number | null | undefined) =>
  time ? clock(time, zone.value) : '—';
const reason = computed(() =>
  job.value
    ? jobReason(job.value, m.value, zone.value, now.value, locale.value)
    : '',
);

/** The short line after the status. */
const statusNote = computed(() => {
  const j = job.value;
  if (!j) return { text: '', tone: '' };
  switch (j.status) {
    case 'waiting_input':
      return {
        text: j.question ? m.value.job.since(at(j.question.askedAt)) : '',
        tone: 'text-wait',
      };
    case 'running':
      return {
        text: j.lastProgress
          ? m.value.job.roundNote(j.progress.length, at(j.lastProgress.at))
          : '',
        tone: 'muted',
      };
    case 'waiting_quota':
      return { text: reason.value, tone: 'text-warn' };
    case 'queued':
    case 'cancelled':
      return { text: reason.value, tone: 'muted' };
    case 'interrupted':
    case 'timed_out':
      return {
        text: m.value.job.endedNote(
          shortTime(j.endedAt ?? 0, zone.value, now.value || Date.now()),
          j.stateReason ?? '',
        ),
        tone: 'muted',
      };
    default:
      return {
        text: j.endedAt
          ? m.value.job.ended(
              shortTime(j.endedAt, zone.value, now.value || Date.now()),
            )
          : '',
        tone: 'muted',
      };
  }
});

const total = computed(() =>
  job.value
    ? duration(
        (job.value.endedAt ?? (now.value || Date.now())) - job.value.startedAt,
        locale.value,
      )
    : '',
);

/** The open question, which the card shows; the record lists the rest. */
const openExchange = computed(() =>
  job.value?.status === 'waiting_input'
    ? job.value.exchanges.findLast(({ answer }) => !answer)
    : undefined,
);
const history = computed(() =>
  (job.value?.exchanges ?? []).filter((item) => item !== openExchange.value),
);
const proposal = computed(() => job.value?.question?.proposal ?? null);
const proposalInOptions = computed(
  () =>
    proposal.value !== null &&
    (job.value?.question?.options ?? []).includes(proposal.value),
);

/* Answer */
const picked = ref<string>();
const typed = ref('');
const feedback = useTemplateRef<HTMLElement>('feedback');
const sentNotice = useTemplateRef<HTMLElement>('sentNotice');
/** Keeps the result of an answer in view, also on a phone. */
async function reveal(target: () => HTMLElement | null | undefined) {
  await nextTick();
  target()?.scrollIntoView({ block: 'nearest' });
}
const write = useWrite(() => {
  void reveal(() => sentNotice.value);
  void page.refresh().then(() => reveal(() => sentNotice.value));
});
const answer = computed(() => typed.value.trim() || picked.value || '');
async function send() {
  if (!job.value || !answer.value) return;
  await write.send('/api/develop/job-reply', {
    jobId: job.value.id,
    text: answer.value,
  });
  if (write.failure.value) await reveal(() => feedback.value);
}

/* Ended without success */
const end = computed(() => {
  const j = job.value;
  if (!j || !j.endedAt) return;
  const e = m.value.job.end;
  const code = j.stateReason ?? '';
  switch (j.status) {
    case 'failed':
      return {
        title: j.error ? e.failed(j.error) : e.failedPlain,
        meta: m.value.job.ended(at(j.endedAt)),
        body: e.failedBody,
      };
    case 'interrupted':
      return {
        title: e.interrupted[code] ?? e.interruptedPlain,
        meta: `${at(j.endedAt)} · ${code}`,
        body:
          e.interruptedBody[code]?.(
            j.runnerId ?? '—',
            at(j.endedAt - 10 * 60_000),
          ) ?? '',
      };
    case 'timed_out':
      return {
        title: e.timedOut(limitText(j.timeoutMs, locale.value)),
        meta: `${at(j.endedAt)} · ${code || 'timeout'}`,
        body: e.timedOutBody,
      };
  }
});

/* Waiting for quota */
const quotaSince = computed(
  () => job.value?.states.findLast(({ to }) => to === 'waiting_quota')?.at,
);

/* Status changes */
function stateNote(item: DevelopJobPage['states'][number]) {
  const j = job.value!;
  const r = m.value.jobs.reason;
  const code = item.reason?.code;
  switch (item.to) {
    case 'queued':
      if (!code) return '';
      if (code === 'runner_busy')
        return r.runner_busy(item.reason?.detail ?? '');
      return code in r ? (r[code as 'updating'] as string) : r.other(code);
    case 'running':
      return j.runnerId ?? '';
    case 'waiting_input': {
      // The question asked when the job started to wait.
      const asked = j.exchanges.findLast(
        ({ askedAt }) => askedAt <= item.at + 60_000,
      );
      return asked ? questionLine(asked.text, 40) : '';
    }
    case 'waiting_quota': {
      const reset = Number(item.reason?.detail);
      return r.quota(
        Number.isSafeInteger(reset)
          ? shortTime(reset, zone.value, now.value || Date.now())
          : '',
      );
    }
    case 'cancelled':
      return code ?? '';
    case 'interrupted':
      return code ? (r.interrupted[code] ?? code) : '';
    case 'timed_out':
      return r.timeout(limitText(j.timeoutMs, locale.value));
    case 'failed':
      return j.error ?? '';
    case 'done':
      return j.pr?.number ? `PR #${j.pr.number}` : '';
    default:
      return '';
  }
}
const toneVar = (status: JobStatus) =>
  ({
    ok: 'var(--ok)',
    run: 'var(--run)',
    warn: 'var(--warn)',
    bad: 'var(--bad)',
    wait: 'var(--wait)',
    neutral: 'var(--neutral)',
    primary: 'var(--primary)',
  })[runnerJobTone(status)];

/* Report */
const reportSize = computed(() => {
  const size = new Blob([job.value?.report ?? '']).size;
  return size < 1024 ? `${size} B` : `${(size / 1024).toFixed(1)} KB`;
});
const noReportBody = computed(() => {
  const j = job.value;
  if (!j || active.value) return m.value.job.noReportRunning;
  const text = m.value.job.noReportEnded[j.status];
  return typeof text === 'function'
    ? text(j.stateReason ?? 'user')
    : (text ?? '');
});
const reportDialog = useTemplateRef<HTMLDialogElement>('reportDialog');

/** Placeholder widths of the eight facts while the job loads. */
const factWidths = [
  'sk-w60p',
  'sk-w80p',
  'sk-w50p',
  'sk-w70p',
  'sk-w65p',
  'sk-w85p',
  'sk-w55p',
  'sk-w75p',
];

/* Changes */
const added = computed(() =>
  (job.value?.files ?? []).reduce((sum, file) => sum + file.insertions, 0),
);
const deleted = computed(() =>
  (job.value?.files ?? []).reduce((sum, file) => sum + file.deletions, 0),
);
const noChanges = computed(() =>
  active.value
    ? m.value.job.noChangesActive
    : job.value?.status === 'cancelled'
      ? m.value.job.noChangesCancelled
      : m.value.job.noChanges,
);

/* Error */
const copied = ref(false);
async function copyError() {
  const error = page.error.value;
  if (!error) return;
  await navigator.clipboard.writeText(
    JSON.stringify(
      {
        status: error.status,
        path: error.path,
        at: new Date(error.at).toISOString(),
        error: error.key,
        body: error.body,
      },
      null,
      2,
    ),
  );
  copied.value = true;
}
</script>

<template>
  <div class="job-page">
    <nav class="crumbs job-crumbs" :aria-label="m.job.crumbs">
      <NuxtLink to="/jobs">{{ m.job.crumbs }}</NuxtLink>
      <span aria-hidden="true">/</span>
      <span class="mono">{{ job ? shortJobId(job.id) : shortJobId(id) }}</span>
    </nav>

    <div v-if="!job && page.error.value" class="empty job-error">
      <span class="mono error-id">{{ shortJobId(id) }}</span>
      <h1>
        {{
          page.error.value.status === 404 ? m.job.notFound.title : m.error.title
        }}
      </h1>
      <p>
        {{
          page.error.value.status === 404
            ? m.job.notFound.body
            : (m.error.keys[page.error.value.key] ?? m.error.keys.internal)
        }}
      </p>
      <div role="alert" class="error-line mono">
        {{ m.error.status }} {{ page.error.value.status || m.error.network }} ·
        {{ m.error.path }} GET {{ page.error.value.path }} · {{ m.error.time }}
        {{ dateTime(page.error.value.at, zone) }}
      </div>
      <div class="row center">
        <Button :label="m.retry" @click="page.refresh()" />
        <Button
          severity="secondary"
          outlined
          :label="copied ? m.copied : m.copyError"
          @click="copyError"
        />
      </div>
    </div>

    <div v-else-if="!job" class="stack" role="status" :aria-label="m.loading">
      <div class="sk-head">
        <span class="sk sk-w80 sk-h18" />
        <span class="sk sk-w260 sk-h20" />
        <span class="sk sk-w60 sk-h20" />
      </div>
      <div class="card sk-facts">
        <div v-for="width in factWidths" :key="width">
          <span class="sk sk-w40p sk-h10" />
          <span class="sk" :class="width" />
        </div>
      </div>
      <div class="card sk-lines">
        <span class="sk sk-w120 sk-h16" />
        <span class="sk sk-w80p" />
        <span class="sk sk-w65p" />
        <span class="sk sk-w72p" />
      </div>
    </div>

    <template v-else>
      <header class="job-header">
        <div class="job-title">
          <span class="mono muted job-id">{{ shortJobId(job.id) }}</span>
          <h1 class="wrap-any">{{ job.label }}</h1>
          <StatusBadge
            :tone="runnerJobTone(job.status)"
            :text="m.jobStatus[job.status]"
          />
          <span v-if="statusNote.text" :class="statusNote.tone">{{
            statusNote.text
          }}</span>
        </div>
        <dl class="card job-facts">
          <div>
            <dt>{{ m.job.fields.ticket }}</dt>
            <dd>
              <NuxtLink
                v-if="job.ticketId !== null"
                :to="`/develop/${job.ticketId}`"
                >#{{ job.ticketId }} {{ job.ticketTitle }}</NuxtLink
              >
              <span v-else class="muted">{{ m.job.noTicket }}</span>
            </dd>
          </div>
          <div>
            <dt>{{ m.job.fields.runner }}</dt>
            <dd class="wrap-any">
              <NuxtLink v-if="job.runnerId" to="/runners">{{
                job.runnerId
              }}</NuxtLink>
              <span v-else>—</span>
            </dd>
          </div>
          <div>
            <dt>{{ m.job.fields.delivery }}</dt>
            <dd>
              {{
                job.deliveryMode ? (m.jobs.modes[job.deliveryMode] ?? '—') : '—'
              }}
            </dd>
          </div>
          <div>
            <dt>{{ m.job.fields.pr }}</dt>
            <dd class="wrap-any">
              <a
                v-if="job.pr?.url"
                :href="job.pr.url"
                target="_blank"
                rel="noopener noreferrer"
                >PR {{ job.pr.number ? `#${job.pr.number}` : '' }}</a
              >
              <a
                v-else-if="job.pr?.compareUrl"
                :href="job.pr.compareUrl"
                target="_blank"
                rel="noopener noreferrer"
                >{{ m.job.prCompare }}</a
              >
              <span v-else-if="job.delivery?.error">{{
                m.job.prNotOpened(job.delivery.error)
              }}</span>
              <span v-else>{{ m.job.prNone }}</span>
            </dd>
          </div>
          <div class="wide">
            <dt>{{ m.job.fields.branch }}</dt>
            <dd class="mono small wrap-any">{{ job.branch ?? '—' }}</dd>
          </div>
          <div>
            <dt>{{ m.job.fields.baseHead }}</dt>
            <dd>
              <span class="mono small" :title="job.baseSha ?? undefined">{{
                job.baseSha ? shortSha(job.baseSha) : '—'
              }}</span>
              →
              <span class="mono small" :title="job.headSha ?? undefined">{{
                job.headSha ? shortSha(job.headSha) : '—'
              }}</span>
            </dd>
          </div>
          <div>
            <dt>{{ m.job.fields.time }}</dt>
            <dd>
              {{ total
              }}<span class="muted"
                >／{{ duration(job.activeMs, locale) }}</span
              >
            </dd>
          </div>
          <div>
            <dt>{{ m.job.fields.startEnd }}</dt>
            <dd>
              <span class="mono small">{{
                job.ranAt ? monthDay(job.ranAt, zone) : '—'
              }}</span>
              →
              <span class="mono small">{{
                job.endedAt ? monthDay(job.endedAt, zone) : '—'
              }}</span>
            </dd>
          </div>
        </dl>
      </header>

      <div class="job-columns">
        <div class="job-main">
          <div
            v-if="write.sent.value"
            ref="sentNotice"
            class="notice ok"
            role="status"
          >
            ✓ {{ m.job.question.sent }}
          </div>
          <section
            v-if="job.status === 'waiting_input' && job.question"
            class="card job-question"
            aria-labelledby="job-question"
          >
            <div class="card-head">
              <h2 id="job-question">{{ m.job.question.title }}</h2>
              <span v-if="now" class="small muted">{{
                m.job.question.meta(
                  at(job.question.askedAt),
                  duration(now - job.question.askedAt, locale),
                )
              }}</span>
            </div>
            <div class="card-body stack">
              <MarkdownText :text="job.question.text" class="question-text" />
              <div v-if="proposal && !proposalInOptions" class="small">
                <StatusBadge tone="primary" :text="m.job.question.proposal" />
                {{ proposal }}
              </div>
              <div
                v-if="job.question.options.length"
                role="radiogroup"
                :aria-label="m.job.question.options"
                class="answer-options"
              >
                <button
                  v-for="option in job.question.options"
                  :key="option"
                  type="button"
                  role="radio"
                  class="answer-option"
                  :aria-checked="picked === option"
                  :aria-disabled="!owner || write.sent.value"
                  @click="owner && !write.sent.value && (picked = option)"
                >
                  <span class="radio" aria-hidden="true" />
                  <span class="grow">
                    <span class="label">{{ option }}</span>
                    <StatusBadge
                      v-if="option === proposal"
                      tone="primary"
                      :text="m.job.question.proposal"
                    />
                  </span>
                </button>
              </div>
              <template v-if="owner">
                <div v-if="!write.sent.value" class="stack answer-form">
                  <label for="job-answer" class="small muted label">{{
                    m.job.question.typeLabel
                  }}</label>
                  <textarea
                    id="job-answer"
                    v-model="typed"
                    class="field-input"
                    rows="3"
                    :placeholder="m.job.question.placeholder"
                  />
                  <div class="row">
                    <Button
                      :label="
                        write.sending.value ? m.sending : m.job.question.send
                      "
                      :disabled="write.sending.value || !answer"
                      @click="send"
                    />
                    <span class="small muted">{{
                      m.job.question.picked(picked ?? m.job.question.none)
                    }}</span>
                  </div>
                  <div
                    v-if="write.failure.value"
                    ref="feedback"
                    class="write-error"
                    role="alert"
                  >
                    {{ write.failure.value }}
                  </div>
                </div>
              </template>
              <div v-else class="viewer-note">
                <Lock :size="16" aria-hidden="true" />
                {{ m.job.question.viewer }}
              </div>
            </div>
          </section>

          <section v-if="end" class="card job-end" aria-labelledby="job-end">
            <div class="card-head">
              <h2 id="job-end">{{ end.title }}</h2>
              <span class="small muted">{{ end.meta }}</span>
            </div>
            <div class="card-body">{{ end.body }}</div>
          </section>

          <section
            v-if="job.status === 'waiting_quota'"
            class="card job-quota"
            aria-labelledby="job-quota"
          >
            <div class="card-head">
              <Pause :size="16" aria-hidden="true" class="text-warn" />
              <h2 id="job-quota">{{ m.job.quota.title }}</h2>
              <span v-if="quotaSince && now" class="small muted">{{
                m.job.quota.meta(
                  at(quotaSince),
                  duration(now - quotaSince, locale),
                )
              }}</span>
            </div>
            <dl class="quota-facts">
              <div>
                <dt>{{ m.job.quota.reason }}</dt>
                <dd>
                  {{ m.job.quota.reasonText }} <span class="mono">quota</span>
                </dd>
              </div>
              <div>
                <dt>{{ m.job.quota.reset }}</dt>
                <dd>
                  {{
                    job.quotaResetAt
                      ? monthDay(job.quotaResetAt, zone)
                      : m.job.quota.unknown
                  }}
                </dd>
              </div>
            </dl>
            <div class="card-body muted">{{ m.job.quota.body }}</div>
          </section>

          <section class="card" aria-labelledby="job-history">
            <div class="card-head">
              <h2 id="job-history">{{ m.job.history }}</h2>
              <span v-if="history.length" class="small muted">{{
                m.job.historyCount(history.length)
              }}</span>
            </div>
            <div v-if="!history.length" class="card-body muted">
              {{ m.job.historyEmpty }}
            </div>
            <div v-for="(item, index) in history" :key="index" class="exchange">
              <div class="row-top">
                <span class="mono small muted">{{ at(item.askedAt) }}</span>
                <span class="label wrap-any">{{ item.text }}</span>
              </div>
              <div class="row-top exchange-answer">
                <template v-if="item.answer">
                  <StatusBadge
                    v-if="item.answer.proposal"
                    :tone="
                      item.answer.proposal === 'accepted' ? 'ok' : 'primary'
                    "
                    :text="
                      item.answer.proposal === 'accepted'
                        ? m.job.accepted
                        : m.job.changed
                    "
                  />
                  <span class="wrap-any">{{ item.answer.text }}</span>
                </template>
                <span v-else class="muted">{{ m.job.unanswered }}</span>
              </div>
            </div>
          </section>

          <section class="card" aria-labelledby="job-rounds">
            <div class="card-head">
              <h2 id="job-rounds">{{ m.job.rounds }}</h2>
              <span class="small muted">{{
                job.progress.length
                  ? m.job.roundCount(job.progress.length)
                  : m.job.notStarted
              }}</span>
            </div>
            <ol class="timeline">
              <li v-for="(line, index) in job.progress" :key="index">
                <span
                  class="timeline-dot"
                  :style="{
                    background:
                      index === job.progress.length - 1
                        ? toneVar(job.status)
                        : 'var(--line2)',
                  }"
                />
                <div class="timeline-text">
                  <span class="mono small muted">{{ at(line.at) }}</span>
                  <span class="muted">{{ m.job.round(index + 1) }}</span>
                  <span class="wrap-any grow">{{ line.text }}</span>
                </div>
              </li>
            </ol>
          </section>

          <section class="card" aria-labelledby="job-report">
            <div class="card-head">
              <h2 id="job-report">{{ m.job.report }}</h2>
              <span v-if="job.report && job.endedAt" class="small muted">{{
                m.job.reportMeta(at(job.endedAt), reportSize)
              }}</span>
              <span class="grow" />
              <Button
                v-if="job.report"
                size="small"
                severity="secondary"
                outlined
                :label="m.job.fullscreen"
                @click="reportDialog?.showModal()"
              />
            </div>
            <div v-if="job.report" class="card-body report-body">
              <MarkdownText :text="job.report" />
            </div>
            <div v-else class="empty">
              <FileText :size="28" class="no-report-icon" aria-hidden="true" />
              <strong>{{ m.job.noReport }}</strong>
              <div>{{ noReportBody }}</div>
            </div>
          </section>

          <section class="card" aria-labelledby="job-changes">
            <div class="card-head">
              <h2 id="job-changes">{{ m.job.changes }}</h2>
              <span v-if="job.files.length" class="small muted">{{
                m.job.changeSummary(
                  job.files.length,
                  added,
                  deleted,
                  job.commits.length,
                )
              }}</span>
            </div>
            <div v-if="!job.files.length" class="card-body muted">
              {{ noChanges }}
            </div>
            <div v-else class="table-scroll">
              <table class="data-table files-table">
                <thead>
                  <tr>
                    <th>{{ m.job.file }}</th>
                    <th class="num">{{ m.job.added }}</th>
                    <th class="num">{{ m.job.deleted }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="file in job.files" :key="file.path">
                    <td class="mono small wrap-any">{{ file.path }}</td>
                    <td class="num mono small text-ok">
                      +{{ file.insertions }}
                    </td>
                    <td class="num mono small text-bad">
                      −{{ file.deletions }}
                    </td>
                  </tr>
                </tbody>
              </table>
              <div v-if="job.commits.length" class="commits">
                <div class="small muted label">{{ m.job.commits }}</div>
                <div
                  v-for="commit in job.commits"
                  :key="commit.sha"
                  class="row-top"
                >
                  <span class="mono small" :title="commit.sha">{{
                    shortSha(commit.sha)
                  }}</span>
                  <span class="wrap-any">{{ commit.subject }}</span>
                </div>
              </div>
            </div>
          </section>
        </div>

        <aside class="job-aside" :aria-label="m.job.states">
          <section class="card" aria-labelledby="job-states">
            <div class="card-head">
              <h2 id="job-states">{{ m.job.states }}</h2>
            </div>
            <ol class="timeline">
              <li v-for="(item, index) in job.states" :key="index">
                <span
                  class="timeline-dot"
                  :style="{ background: toneVar(item.to) }"
                />
                <div class="timeline-state">
                  <span class="row-top"
                    ><span class="mono small muted">{{ at(item.at) }}</span
                    ><b>{{ m.jobStatus[item.to] }}</b></span
                  >
                  <span class="small muted wrap-any">{{
                    stateNote(item)
                  }}</span>
                </div>
              </li>
            </ol>
          </section>
          <section
            v-if="job.ticketId !== null"
            class="card"
            aria-labelledby="job-siblings"
          >
            <div class="card-head">
              <h2 id="job-siblings">{{ m.job.siblings }}</h2>
            </div>
            <NuxtLink
              v-for="other in job.siblings"
              :key="other.id"
              :to="`/jobs/${other.id}`"
              class="sibling"
            >
              <span class="mono">{{ shortJobId(other.id) }}</span>
              <span class="truncate grow muted">{{ other.label }}</span>
              <StatusBadge
                :tone="runnerJobTone(other.status)"
                :text="m.jobStatus[other.status]"
              />
            </NuxtLink>
            <div v-if="!job.siblings.length" class="card-body muted">
              {{ m.job.noSiblings }}
            </div>
          </section>
        </aside>
      </div>

      <dialog
        ref="reportDialog"
        class="report-dialog card"
        :aria-label="m.job.report"
      >
        <div class="card-head">
          <h2>{{ m.job.report }}</h2>
          <Button
            class="aside"
            size="small"
            text
            :label="m.job.closeFullscreen"
            @click="reportDialog?.close()"
          />
        </div>
        <div class="card-body">
          <MarkdownText v-if="job.report" :text="job.report" />
        </div>
      </dialog>
    </template>
  </div>
</template>
