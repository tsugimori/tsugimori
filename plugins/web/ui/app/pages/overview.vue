<script setup lang="ts">
import type {
  AdminAgent,
  AdminChat,
  AdminOverview,
  AdminPlatform,
  AdminTaskPage,
  CheckItem,
} from '@tsugimori/plugin-sdk';

import {
  Check,
  ChevronDown,
  MessageSquareText,
  Search,
  TriangleAlert,
} from '@lucide/vue';

import type { Tone } from '../lib/status.ts';

import {
  bytes,
  chatPath,
  clockSeconds,
  dayKey,
  monthDay,
  number,
  platformName,
  seconds,
  taskPath,
  taskTone,
} from '../lib/format.ts';
import { ago, clock, zoneName } from '../lib/time.ts';

definePageMeta({ shell: 'ops' });
const { locale, m, now, zone } = useConsole();
const phone = useMedia(phoneQuery);
const overview = useApi<AdminOverview>(() => '/api/overview');
const agents = useApi<AdminAgent[]>(() => '/api/agents');
const recent = useApi<AdminTaskPage>(() => '/api/tasks?limit=5');
useHead({ title: () => m.value.nav.overview });

const data = computed(() => overview.data.value);
const empty = computed(() => data.value?.totals.tasksToday === 0);
const place = computed(() => zoneName(zone.value, locale.value));
const updated = computed(() => {
  const at = overview.loadedAt.value;
  if (overview.error.value)
    return at
      ? m.value.ops.lastUpdated(clockSeconds(at, zone.value), place.value)
      : undefined;
  if (!data.value) return m.value.loading;
  return at
    ? m.value.ops.updated(clockSeconds(at, zone.value), place.value)
    : undefined;
});

// Today's numbers
const today = computed(() => (now.value ? dayKey(now.value, zone.value) : ''));
const stats = computed(() => {
  const d = data.value;
  if (!d) return [];
  const o = m.value.ov;
  const activeToday = d.chats.filter(
    ({ lastActivity }) =>
      lastActivity !== null && dayKey(lastActivity, zone.value) === today.value,
  ).length;
  const { tasksToday, failedToday, pendingApprovals, silentToday } = d.totals;
  return [
    {
      label: o.stats.chats,
      value: d.totals.chats,
      sub: d.totals.chats ? o.stats.activeToday(activeToday) : o.stats.noChats,
      dot: 'neutral',
      tone: undefined,
      to: '#chats-table',
    },
    {
      label: o.stats.running,
      value: d.tasks.running,
      sub: d.tasks.queued ? o.stats.queued(d.tasks.queued) : o.stats.noQueue,
      dot: 'run',
      tone: undefined,
      to: '/tasks?status=running',
    },
    {
      label: o.stats.tasksToday,
      value: tasksToday,
      sub: tasksToday ? o.stats.silent(silentToday) : '—',
      dot: 'neutral',
      tone: undefined,
      to: '/tasks',
    },
    {
      label: o.stats.failedToday,
      value: failedToday,
      sub: failedToday
        ? o.stats.failRate(
            ((failedToday * 100) / Math.max(1, tasksToday)).toFixed(1),
          )
        : '—',
      dot: 'bad',
      tone: failedToday ? 'bad' : undefined,
      to: '/tasks?status=failed',
    },
    {
      label: o.stats.pending,
      value: pendingApprovals,
      sub: pendingApprovals ? o.stats.toChats : o.stats.noPending,
      dot: 'warn',
      tone: pendingApprovals ? 'warn' : undefined,
      to: '/chats',
    },
  ];
});

// Workspace status
const statusOpen = ref<boolean>();
const platformOpen = ref(new Set<string>());
const platformTone = (state: AdminPlatform['state']): Tone =>
  state === 'running'
    ? 'ok'
    : state === 'starting'
      ? 'run'
      : state === 'retrying'
        ? 'warn'
        : state === 'unavailable'
          ? 'bad'
          : 'neutral';
const issues = computed(() => {
  const d = data.value;
  if (!d) return [];
  const o = m.value.ov.health;
  return [
    ...(d.ingress.probe.state === 'failed' ? [o.webhookFailed] : []),
    ...d.ingress.publications
      .filter(({ state }) => state === 'failed')
      .map(({ name }) => o.endpointFailed(name)),
    ...(d.platforms ?? [])
      .filter(({ state, failure }) => state === 'unavailable' || failure)
      .map(({ kind }) => o.platformFailed(platformName(kind))),
    ...(failedChecks.value ? [o.checksFailedIssue(failedChecks.value)] : []),
  ];
});
const failedChecks = computed(
  () =>
    data.value?.ingress.checks?.filter(({ status }) => status === 'fail')
      .length ?? 0,
);
const warnChecks = computed(
  () =>
    data.value?.ingress.checks?.filter(({ status }) => status === 'warn')
      .length ?? 0,
);
const expanded = computed(
  () => statusOpen.value ?? (issues.value.length > 0 && !phone.value),
);
const recordPercent = computed(() => {
  const records = data.value?.records;
  return records
    ? Math.min(
        100,
        Math.round((records.bytes * 100) / Math.max(1, records.maxBytes)),
      )
    : 0;
});
const okSummary = computed(() => {
  const d = data.value;
  if (!d) return '';
  const o = m.value.ov.health;
  const published = d.ingress.publications.filter(
    ({ state }) => state === 'published',
  ).length;
  const running = (d.platforms ?? [])
    .filter(({ state }) => state === 'running')
    .map(({ kind }) => platformName(kind));
  return [
    d.ingress.probe.state === 'ok' ? o.webhookOk : undefined,
    published ? o.endpointsOk(published) : undefined,
    running.length ? o.platformsRunning(running.join('、')) : undefined,
    d.records.oldestFullTaskAt
      ? o.recordsSince(
          recordPercent.value,
          monthDay(d.records.oldestFullTaskAt, zone.value),
        )
      : o.recordsPercent(recordPercent.value),
  ]
    .filter(Boolean)
    .join(' · ');
});
const probeTone = (state: string): Tone =>
  state === 'ok' ? 'ok' : state === 'failed' ? 'bad' : 'neutral';
const publicationTone = (state: string): Tone =>
  state === 'published'
    ? 'ok'
    : state === 'failed'
      ? 'bad'
      : state === 'ready'
        ? 'run'
        : 'neutral';
/** A setup check's copy in the workspace locale. */
function checkText(check: CheckItem) {
  const localized =
    locale.value === 'zh-TW' ? check.localized?.['zh-TW'] : undefined;
  return {
    title: localized?.title ?? check.title,
    detail: localized?.detail ?? check.detail,
    hint: localized?.hint ?? check.fix?.hint,
  };
}
function togglePlatform(id: string) {
  const next = new Set(platformOpen.value);
  if (!next.delete(id)) next.add(id);
  platformOpen.value = next;
}
function platformDump(platform: AdminPlatform) {
  return [
    `id: ${platform.id}`,
    `kind: ${platform.kind}`,
    `state: ${platform.state}`,
    `login: ${platform.login}`,
    ...(platform.failure ? [`failure: ${platform.failure}`] : []),
  ].join('\n');
}

// Agents
const agentFilter = ref('');
const expandedAgent = ref<string | null>();
const openAgent = computed(() =>
  expandedAgent.value === undefined
    ? phone.value
      ? null
      : (agents.data.value?.find(({ recent }) => recent.length)?.id ?? null)
    : expandedAgent.value,
);
function filterAgent(id: string) {
  agentFilter.value = agentFilter.value === id ? '' : id;
  page.value = 1;
}
function agentRun(agent: AdminAgent) {
  const o = m.value.ov.agents;
  if (agent.state === 'error') return { text: o.error, tone: 'bad' as Tone };
  if (agent.state === 'disabled')
    return { text: o.disabled, tone: 'neutral' as Tone };
  return agent.active
    ? { text: o.running(agent.active), tone: 'run' as Tone }
    : { text: o.idle, tone: 'neutral' as Tone };
}
function agentLogin(agent: AdminAgent) {
  const o = m.value.ov;
  return agent.login === 'signed-in'
    ? { text: o.signedIn, tone: 'ok' as Tone }
    : agent.login === 'required'
      ? { text: o.loginRequired, tone: 'warn' as Tone }
      : undefined;
}
/** The tag after the CLI version: what the setting asks for, or a fallback. */
function cliTag(agent: AdminAgent) {
  const o = m.value.ov.agents;
  const cli = agent.cli;
  if (!cli) return undefined;
  if (cli.fallback)
    return {
      text: cli.bundled ? o.cliFallback : o.cliUpdateFailed,
      tone: 'warn' as Tone,
    };
  if (cli.setting === 'latest')
    return { text: o.cliLatest, tone: 'neutral' as Tone };
  return cli.setting === cli.version
    ? { text: o.cliPinned, tone: 'neutral' as Tone }
    : undefined;
}
const cliNote = (agent: AdminAgent) =>
  !agent.cli?.fallback
    ? ''
    : agent.cli.bundled
      ? m.value.ov.agents.cliFallbackNote(
          agent.cli.setting ?? '',
          agent.cli.fallback,
        )
      : m.value.ov.agents.cliUpdateFailedNote(
          agent.cli.version,
          agent.cli.fallback,
        );

// Recent tasks
const currentTools = computed(
  () =>
    new Map(
      (data.value?.chats ?? []).flatMap(({ activeTasks }) =>
        activeTasks.map(({ id, currentTool }) => [id, currentTool] as const),
      ),
    ),
);
const recentRows = computed(() =>
  (recent.data.value?.tasks ?? []).map((task) => {
    const o = m.value.ov.recent;
    const running = task.status === 'running' || task.status === 'sending';
    const tool = currentTools.value.get(task.id);
    const at = task.startedAt ?? task.createdAt;
    const elapsed =
      task.durationMs ?? (running && now.value ? now.value - at : null);
    return {
      task,
      label: task.silent
        ? m.value.ops.noReply
        : (m.value.ops.status[task.status] ?? task.status),
      tone: taskTone(task.status, task.silent),
      time:
        elapsed === null
          ? '—'
          : seconds(elapsed, locale.value) + (running ? '…' : ''),
      meta: [task.agentId, clock(at, zone.value)].filter(Boolean).join(' · '),
      note: task.silent
        ? { text: m.value.ops.silentReason, tone: 'wait' }
        : task.error
          ? { text: task.error, tone: 'bad' }
          : running && tool
            ? { text: o.currentTool(tool), tone: 'muted' }
            : undefined,
    };
  }),
);

// Chats
const search = ref('');
const platformFilter = ref('');
const sortByMessages = ref(false);
const page = ref(1);
const perPage = 6;
const platforms = computed(() => [
  ...new Set((data.value?.chats ?? []).map(({ platform }) => platform)),
]);
const agentIds = computed(() => [
  ...new Set([
    ...(agents.data.value ?? []).map(({ id }) => id),
    ...(data.value?.chats ?? []).flatMap(({ route }) =>
      route.agentId ? [route.agentId] : [],
    ),
  ]),
]);
const chats = computed(() => {
  const term = search.value.trim().toLowerCase();
  const rows = (data.value?.chats ?? []).filter(
    (chat) =>
      (!agentFilter.value || chat.route.agentId === agentFilter.value) &&
      (!platformFilter.value || chat.platform === platformFilter.value) &&
      (!term ||
        [chat.title, chat.chatId, chat.threadId].some((value) =>
          value?.toLowerCase().includes(term),
        )),
  );
  return sortByMessages.value
    ? rows.sort((a, b) => b.messageCount - a.messageCount)
    : rows;
});
const pages = computed(() =>
  Math.max(1, Math.ceil(chats.value.length / perPage)),
);
const shown = computed(() => {
  const current = Math.min(page.value, pages.value);
  return chats.value.slice((current - 1) * perPage, current * perPage);
});
const filtered = computed(
  () => !!(agentFilter.value || platformFilter.value || search.value.trim()),
);
watch([search, platformFilter, sortByMessages], () => (page.value = 1));
function clearFilters() {
  agentFilter.value = '';
  platformFilter.value = '';
  search.value = '';
}
function activity(chat: AdminChat) {
  const at = chat.lastActivity;
  const o = m.value.ov.chats;
  if (at === null || !now.value) return { tone: 'none', title: o.inactive };
  if (now.value - at <= 5 * 60_000) return { tone: 'fresh', title: o.fresh };
  if (dayKey(at, zone.value) === today.value)
    return { tone: 'today', title: o.today };
  return { tone: 'none', title: o.inactive };
}
const thinking = (value: string | undefined) =>
  value ? (m.value.ops.thinking[value] ?? value) : undefined;
function routeLine(chat: AdminChat) {
  const { model, thinking: level, serviceTier } = chat.route;
  const effort = thinking(level);
  return {
    model: model ?? '—',
    rest: [
      effort ? m.value.ov.chats.effort(effort) : undefined,
      serviceTier === 'fast' || serviceTier === 'priority'
        ? m.value.ops.fast
        : undefined,
    ].filter(Boolean),
  };
}
function summaryText(chat: AdminChat) {
  return chat.summary
    ? `#${number(chat.summary.throughSeq)} / #${number(chat.latestSeq)}`
    : '—';
}
</script>

<template>
  <div class="page-title">
    <h1>{{ m.nav.overview }}</h1>
    <span v-if="updated" class="muted">{{ updated }}</span>
  </div>

  <template v-if="overview.error.value">
    <LoadError :error="overview.error.value" @retry="overview.refresh()" />
    <div v-if="!data" class="emp ov-after">{{ m.ov.errorAfter }}</div>
  </template>

  <div
    v-if="!data && !overview.error.value"
    class="ov-stack"
    aria-busy="true"
    :aria-label="m.loading"
  >
    <div class="ov-stats">
      <div v-for="n in 5" :key="n" class="pn ov-skel-stat">
        <span class="sk w48" /><span class="sk w32 tall" /><span
          class="sk w60"
        />
      </div>
    </div>
    <div class="pn ov-skel-line">
      <span class="sk w96px" /><span class="sk w40" />
    </div>
    <div class="ov-split">
      <div class="pn ov-main">
        <div class="ph"><span class="sk w60px" /></div>
        <div v-for="w in [38, 30, 34]" :key="w" class="ov-skel-row">
          <span class="sk" :class="'w' + w" /><span class="grow" /><span
            class="sk w56px tag"
          /><span class="sk w40px" />
        </div>
      </div>
      <div class="pn ov-side-skel">
        <div class="ph"><span class="sk w72px" /></div>
        <div v-for="w in [62, 48, 71, 55, 40]" :key="w" class="ov-skel-recent">
          <span class="sk" :class="'w' + w" /><span class="sk w40" />
        </div>
      </div>
    </div>
    <div class="pn">
      <div class="ph"><span class="sk w64px" /></div>
      <div v-for="w in [71, 55, 40, 66, 52, 62]" :key="w" class="ov-skel-row">
        <span class="sk w56px tag" /><span class="sk" :class="'w' + w" /><span
          class="grow"
        /><span class="sk w64px" /><span class="sk w48px" />
      </div>
    </div>
  </div>

  <template v-if="data">
    <div class="ov-stats" :aria-label="m.ov.stats.label">
      <NuxtLink
        v-for="stat in stats"
        :key="stat.label"
        :to="stat.to"
        class="pn ov-stat"
      >
        <span class="ov-stat-label"
          ><span class="dot" :class="'bg-' + stat.dot" />{{ stat.label }}</span
        >
        <strong :class="stat.tone && 'text-' + stat.tone">{{
          number(stat.value)
        }}</strong>
        <span class="sub">{{ stat.sub }}</span>
      </NuxtLink>
    </div>

    <section
      v-if="!expanded"
      class="pn ov-compact"
      :aria-label="m.ov.health.title"
    >
      <template v-if="!issues.length">
        <span class="ov-allok"
          ><Check :size="16" aria-hidden="true" />{{ m.ov.health.allOk }}</span
        >
        <span class="muted ov-compact-text">{{ okSummary }}</span>
      </template>
      <template v-else>
        <h2 class="ov-h2">{{ m.ov.health.title }}</h2>
        <span class="tg tone-bad">{{ m.ov.health.issues(issues.length) }}</span>
        <span class="ov-compact-text">{{ issues.join(' · ') }}</span>
      </template>
      <button
        type="button"
        class="bt"
        :aria-expanded="false"
        @click="statusOpen = true"
      >
        {{ m.ov.health.details }}
      </button>
    </section>
    <section v-else class="pn" aria-labelledby="ov-health">
      <div class="ph ov-health-head">
        <h2 id="ov-health">{{ m.ov.health.title }}</h2>
        <span class="tg" :class="issues.length ? 'tone-bad' : 'tone-ok'">{{
          issues.length ? m.ov.health.issues(issues.length) : m.ov.health.allOk
        }}</span>
        <span class="grow" />
        <span v-if="data.ingress.probe.checkedAt" class="meta">{{
          m.ov.health.probedAt(
            clockSeconds(Date.parse(data.ingress.probe.checkedAt), zone),
          )
        }}</span>
        <button
          type="button"
          class="bt ov-collapse"
          :aria-expanded="true"
          @click="statusOpen = false"
        >
          {{ m.ops.collapse }}
        </button>
      </div>
      <div class="okv">
        <span class="hd">{{ m.ov.health.webhook }}</span>
        <div class="line wrap">
          <span
            class="tg"
            :class="'tone-' + probeTone(data.ingress.probe.state)"
            >{{ m.ov.health.probe[data.ingress.probe.state] }}</span
          >
          <span v-if="data.ingress.probe.baseUrl" class="line ov-url">
            <span class="mono tr1" :title="data.ingress.probe.baseUrl">{{
              data.ingress.probe.baseUrl
            }}</span>
            <CopyIcon
              :label="m.ov.health.copyWebhook"
              :text="data.ingress.probe.baseUrl"
            />
          </span>
          <span
            v-if="data.ingress.probe.reason"
            :class="
              data.ingress.probe.state === 'failed' ? 'text-bad' : 'muted'
            "
            >{{ data.ingress.probe.reason }}
            <code v-if="data.ingress.probe.reasonCode" class="cd">{{
              data.ingress.probe.reasonCode
            }}</code></span
          >
          <span v-if="data.ingress.probe.checkedAt && now" class="sub">{{
            m.ov.health.checkedAgo(
              ago(Date.parse(data.ingress.probe.checkedAt), now, locale),
            )
          }}</span>
        </div>
      </div>
      <div class="okv">
        <span class="hd">{{ m.ov.health.endpoints }}</span>
        <div class="cell-col ov-gap6">
          <div
            v-for="endpoint in data.ingress.publications"
            :key="endpoint.name"
            class="line wrap ov-endpoint"
          >
            <span class="ov-name">{{ endpoint.name }}</span>
            <span
              class="tg ov-tag"
              :class="'tone-' + publicationTone(endpoint.state)"
              >{{ m.ov.health.publication[endpoint.state] }}</span
            >
            <span
              class="mono tr1 ov-endpoint-url"
              :class="{ muted: !endpoint.url }"
              :title="endpoint.url"
              >{{ endpoint.url ?? '—' }}</span
            >
            <span
              v-if="endpoint.reason"
              :class="endpoint.state === 'failed' ? 'text-bad' : 'muted'"
              >{{ endpoint.reason }}
              <code v-if="endpoint.reasonCode" class="cd">{{
                endpoint.reasonCode
              }}</code></span
            >
          </div>
          <span v-if="!data.ingress.publications.length" class="muted">{{
            m.ov.health.noEndpoints
          }}</span>
        </div>
      </div>
      <div class="okv">
        <span class="hd">{{ m.ov.health.platforms }}</span>
        <div class="cell-col ov-gap6">
          <template v-for="platform in data.platforms ?? []" :key="platform.id">
            <div class="line wrap">
              <span
                class="ov-name"
                :class="{
                  'text-bad ov-down': platform.state === 'unavailable',
                }"
                :title="platform.id"
                >{{ platformName(platform.kind) }}</span
              >
              <span
                class="tg"
                :class="'tone-' + platformTone(platform.state)"
                >{{ m.ov.health.platformState[platform.state] }}</span
              >
              <span class="sub"
                >{{
                  platform.login === 'signed-in'
                    ? m.ov.signedIn
                    : platform.login === 'required'
                      ? m.ov.loginRequired
                      : ''
                }}<template v-if="platform.state === 'unavailable'">
                  ·
                  {{
                    m.ov.health.cannotReach(platformName(platform.kind))
                  }}</template
                ></span
              >
            </div>
            <div v-if="platform.failure" class="line ov-indent">
              <code class="mono tr1 ov-failure">{{
                platform.failure.split('\n', 1)[0]
              }}</code>
              <button
                type="button"
                class="lk small"
                :aria-expanded="platformOpen.has(platform.id)"
                @click="togglePlatform(platform.id)"
              >
                {{
                  platformOpen.has(platform.id)
                    ? m.ov.health.hideError
                    : m.ov.health.showError
                }}
              </button>
            </div>
            <pre
              v-if="platform.failure && platformOpen.has(platform.id)"
              class="pre ov-indent"
              >{{ platformDump(platform) }}</pre>
          </template>
          <span v-if="!data.platforms?.length" class="muted">{{
            m.ov.health.noPlatforms
          }}</span>
        </div>
      </div>
      <div v-if="data.ingress.checks" class="okv">
        <span class="hd">{{ m.ov.health.checks }}</span>
        <div class="line wrap">
          <span
            class="tg"
            :class="
              failedChecks ? 'tone-bad' : warnChecks ? 'tone-warn' : 'tone-ok'
            "
            >{{
              failedChecks
                ? m.ov.health.checksFailed(failedChecks)
                : warnChecks
                  ? m.ov.health.checksWarn(warnChecks)
                  : m.ov.health.checksOk
            }}</span
          >
          <span class="sub"
            >{{ m.ov.health.checkCount(data.ingress.checks.length)
            }}<template v-if="data.ingress.checksAt">
              ·
              {{ clock(Date.parse(data.ingress.checksAt), zone) }}</template
            ></span
          >
        </div>
        <div
          v-for="check in data.ingress.checks.filter(
            ({ status }) => status === 'fail' || status === 'warn',
          )"
          :key="check.id"
          class="cell-col ov-check"
        >
          <span class="line wrap">
            <span
              class="tg"
              :class="check.status === 'fail' ? 'tone-bad' : 'tone-warn'"
              >{{
                check.status === 'fail'
                  ? m.ov.health.checkFail
                  : m.ov.health.checkWarn
              }}</span
            >
            <b>{{ checkText(check).title }}</b>
          </span>
          <span>{{ checkText(check).detail }}</span>
          <span v-if="checkText(check).hint" class="sub">{{
            checkText(check).hint
          }}</span>
          <code v-if="check.fix?.command" class="cd brk"
            >{{ check.fix.sudo ? 'sudo ' : ''
            }}{{ check.fix.command.join(' ') }}</code
          >
        </div>
      </div>
      <div class="okv">
        <span class="hd">{{ m.ov.health.records }}</span>
        <div class="line wrap ov-records">
          <span
            ><b>{{ bytes(data.records.bytes) }}</b
            >{{ ' '
            }}<span class="muted"
              >/ {{ bytes(data.records.maxBytes) }}</span
            ></span
          >
          <div
            class="ov-bar"
            role="progressbar"
            :aria-label="m.ov.health.records"
            aria-valuemin="0"
            aria-valuemax="100"
            :aria-valuenow="recordPercent"
          >
            <span :style="{ width: recordPercent + '%' }" />
          </div>
          <span class="label">{{ recordPercent }}%</span>
          <span v-if="data.records.oldestFullTaskAt" class="sub">{{
            m.ov.health.fullSince(monthDay(data.records.oldestFullTaskAt, zone))
          }}</span>
        </div>
      </div>
    </section>

    <div class="ov-split">
      <section class="pn ov-main" aria-labelledby="ov-agents">
        <div class="ph">
          <h2 id="ov-agents">{{ m.ov.agents.title }}</h2>
          <span class="muted">{{ agents.data.value?.length ?? '' }}</span>
          <span class="grow" />
          <span class="meta hide-phone">{{ m.ov.agents.hint }}</span>
        </div>
        <div v-if="agents.error.value" class="ov-pad">
          <LoadError :error="agents.error.value" @retry="agents.refresh()" />
        </div>
        <LoadingRows v-else-if="!agents.data.value" :rows="3" />
        <div v-else-if="!agents.data.value.length" class="emp">
          {{ m.ov.agents.none }}
        </div>
        <template v-else-if="!phone">
          <div class="scroll-x">
            <div role="table" :aria-label="m.ov.agents.title" class="ov-agents">
              <div role="row" class="gt-head hd">
                <span role="columnheader">{{ m.ov.agents.agent }}</span>
                <span role="columnheader">{{ m.ov.agents.model }}</span>
                <span role="columnheader">{{ m.ov.agents.state }}</span>
                <span role="columnheader">{{ m.ov.agents.inUse }}</span>
                <span role="columnheader" class="right">{{
                  m.ov.agents.today
                }}</span>
                <span role="columnheader" class="right">{{
                  m.ov.agents.failed
                }}</span>
                <span role="columnheader">{{ m.ov.agents.last }}</span>
              </div>
              <template v-for="agent in agents.data.value" :key="agent.id">
                <div role="row" class="gt-row rw">
                  <span role="cell" class="cell-col">
                    <span class="line"
                      ><b>{{ agent.id }}</b
                      ><span v-if="agent.isDefault" class="tg tone-primary">{{
                        m.ov.agents.default
                      }}</span></span
                    >
                    <span class="mono muted ov-impl">{{
                      agent.implementation
                    }}</span>
                    <span
                      v-if="agent.failure"
                      class="sub text-bad tr1"
                      :title="agent.failure"
                      >{{ agent.failure.split('\n', 1)[0] }}</span
                    >
                  </span>
                  <span role="cell" class="cell-col">
                    <span class="mono tr1 ov-cell-line">{{
                      agent.model ?? '—'
                    }}</span>
                    <span v-if="agent.cli" class="line wrap ov-gap4 ov-cli">
                      <span class="mono muted">{{
                        m.ov.agents.cli(agent.cli.version)
                      }}</span>
                      <span
                        v-if="cliTag(agent)"
                        class="tg"
                        :class="'tone-' + cliTag(agent)!.tone"
                        >{{ cliTag(agent)!.text }}</span
                      >
                    </span>
                  </span>
                  <span role="cell" class="line wrap ov-gap4">
                    <span class="tg" :class="'tone-' + agentRun(agent).tone">{{
                      agentRun(agent).text
                    }}</span>
                    <span
                      v-if="agentLogin(agent)"
                      class="tg"
                      :class="'tone-' + agentLogin(agent)!.tone"
                      >{{ agentLogin(agent)!.text }}</span
                    >
                  </span>
                  <span role="cell"
                    ><button
                      type="button"
                      class="lk"
                      :class="{ strong: agentFilter === agent.id }"
                      :aria-pressed="agentFilter === agent.id"
                      @click="filterAgent(agent.id)"
                    >
                      {{ m.ov.agents.chats(agent.chats) }}
                    </button></span
                  >
                  <span role="cell" class="right num">{{
                    number(agent.tasksToday)
                  }}</span>
                  <span
                    role="cell"
                    class="right num"
                    :class="agent.failedToday ? 'text-bad strong' : 'muted'"
                    >{{ number(agent.failedToday) }}</span
                  >
                  <span role="cell">
                    <button
                      v-if="agent.recent.length"
                      type="button"
                      class="lk plain"
                      :aria-expanded="openAgent === agent.id"
                      @click="
                        expandedAgent = openAgent === agent.id ? null : agent.id
                      "
                    >
                      {{
                        agent.lastActivity && now
                          ? ago(agent.lastActivity, now, locale)
                          : m.ov.agents.never
                      }}<ChevronDown
                        :size="12"
                        aria-hidden="true"
                        class="muted"
                        :class="{ rot180: openAgent === agent.id }"
                      />
                    </button>
                    <span v-else class="muted">{{
                      agent.lastActivity && now
                        ? ago(agent.lastActivity, now, locale)
                        : m.ov.agents.never
                    }}</span>
                  </span>
                </div>
                <div v-if="cliNote(agent)" class="ov-cli-note text-warn">
                  <TriangleAlert :size="14" aria-hidden="true" />
                  <span>{{ cliNote(agent) }}</span>
                </div>
                <div v-if="openAgent === agent.id" class="ov-agent-recent">
                  <span class="hd">{{ m.ov.recent.title }}</span>
                  <NuxtLink
                    v-for="task in agent.recent"
                    :key="task.id"
                    :to="taskPath(task.id)"
                    class="line ov-agent-task"
                  >
                    <span class="mono text-primary">{{
                      task.id.slice(0, 8)
                    }}</span>
                    <span class="tr1">{{ task.chatTitle }}</span>
                    <span class="tg" :class="'tone-' + taskTone(task.status)">{{
                      m.ops.status[task.status] ?? task.status
                    }}</span>
                    <span class="sub num">{{
                      clock(task.startedAt ?? task.createdAt, zone)
                    }}</span>
                  </NuxtLink>
                </div>
              </template>
            </div>
          </div>
        </template>
        <template v-else>
          <div
            v-for="agent in agents.data.value"
            :key="agent.id"
            class="rw ov-agent-card"
          >
            <span class="line">
              <b>{{ agent.id }}</b>
              <span v-if="agent.isDefault" class="tg tone-primary">{{
                m.ov.agents.default
              }}</span>
              <span class="grow" />
              <span class="tg" :class="'tone-' + agentRun(agent).tone">{{
                agentRun(agent).text
              }}</span>
              <span
                v-if="agentLogin(agent)"
                class="tg"
                :class="'tone-' + agentLogin(agent)!.tone"
                >{{ agentLogin(agent)!.text }}</span
              >
            </span>
            <span class="mono tr1 muted"
              >{{ agent.implementation }} · {{ agent.model ?? '—' }}</span
            >
            <span v-if="agent.cli" class="line wrap ov-gap4 ov-cli">
              <span class="mono muted">{{
                m.ov.agents.cli(agent.cli.version)
              }}</span>
              <span
                v-if="cliTag(agent)"
                class="tg"
                :class="'tone-' + cliTag(agent)!.tone"
                >{{ cliTag(agent)!.text }}</span
              >
            </span>
            <span v-if="cliNote(agent)" class="ov-cli-note text-warn">
              <TriangleAlert :size="14" aria-hidden="true" />
              <span>{{ cliNote(agent) }}</span>
            </span>
            <span class="line wrap ov-gap12">
              <button
                type="button"
                class="lk tall-touch"
                :aria-pressed="agentFilter === agent.id"
                @click="filterAgent(agent.id)"
              >
                {{ m.ov.agents.chats(agent.chats) }}
              </button>
              <span>{{ m.ov.agents.todayShort(agent.tasksToday) }}</span>
              <span :class="agent.failedToday ? 'text-bad' : 'muted'">{{
                m.ov.agents.failedShort(agent.failedToday)
              }}</span>
              <span class="muted">{{
                agent.lastActivity && now
                  ? ago(agent.lastActivity, now, locale)
                  : m.ov.agents.never
              }}</span>
            </span>
          </div>
        </template>
      </section>

      <div class="ov-side">
        <section class="pn" aria-labelledby="ov-recent">
          <div class="ph">
            <h2 id="ov-recent">{{ m.ov.recent.title }}</h2>
            <span class="grow" />
            <NuxtLink to="/tasks" class="small-link">{{
              m.ov.recent.all
            }}</NuxtLink>
          </div>
          <div v-if="recent.error.value" class="ov-pad">
            <LoadError :error="recent.error.value" @retry="recent.refresh()" />
          </div>
          <LoadingRows v-else-if="!recent.data.value" :rows="5" />
          <div v-else-if="!recentRows.length" class="emp ov-recent-empty">
            {{ m.ov.recent.none }}
          </div>
          <NuxtLink
            v-for="row in recentRows"
            :key="row.task.id"
            :to="taskPath(row.task.id)"
            class="rw ov-recent-row"
          >
            <span
              ><span class="tg" :class="'tone-' + row.tone">{{
                row.label
              }}</span></span
            >
            <span class="line">
              <span class="tr1 label">{{ row.task.chatTitle }}</span>
              <span class="tg small tone-outline">{{
                platformName(row.task.platform)
              }}</span>
            </span>
            <span class="num sub">{{ row.time }}</span>
            <span class="ov-span2 sub">{{ row.meta }}</span>
            <span
              v-if="row.note"
              class="ov-span2 sub"
              :class="row.note.tone !== 'muted' && 'text-' + row.note.tone"
              >{{ row.note.text }}</span
            >
          </NuxtLink>
        </section>
      </div>
    </div>

    <section id="chats-table" class="pn" aria-labelledby="ov-chats">
      <div class="ph">
        <h2 id="ov-chats">{{ m.ov.chats.title }}</h2>
        <span class="muted">{{ number(chats.length) }}</span>
      </div>
      <div v-if="data.chats.length || filtered" class="line wrap ov-toolbar">
        <label class="in ov-search">
          <Search :size="13" aria-hidden="true" />
          <input
            v-model="search"
            type="search"
            :aria-label="m.ov.chats.search"
            :placeholder="m.ov.chats.searchPlaceholder"
          />
        </label>
        <label class="bt ov-select" :class="{ active: platformFilter }">
          <span>{{
            m.ov.chats.filter(
              m.ov.chats.platform,
              platformFilter ? platformName(platformFilter) : m.ops.all,
            )
          }}</span>
          <select v-model="platformFilter" :aria-label="m.ov.chats.platform">
            <option value="">{{ m.ops.all }}</option>
            <option v-for="item in platforms" :key="item" :value="item">
              {{ platformName(item) }}
            </option>
          </select>
          <ChevronDown :size="12" aria-hidden="true" />
        </label>
        <label class="bt ov-select" :class="{ active: agentFilter }">
          <span>{{
            m.ov.chats.filter(m.ov.chats.agent, agentFilter || m.ops.all)
          }}</span>
          <select
            v-model="agentFilter"
            :aria-label="m.ov.chats.agent"
            @change="page = 1"
          >
            <option value="">{{ m.ops.all }}</option>
            <option v-for="item in agentIds" :key="item" :value="item">
              {{ item }}
            </option>
          </select>
          <ChevronDown :size="12" aria-hidden="true" />
        </label>
        <button v-if="filtered" type="button" class="bt" @click="clearFilters">
          {{ m.ops.clearFilters }}
        </button>
        <span class="grow" />
        <span class="meta">{{
          sortByMessages ? m.ov.chats.sortMessages : m.ov.chats.sortActivity
        }}</span>
      </div>
      <div v-if="shown.length && !phone" class="scroll-x">
        <div role="table" :aria-label="m.ov.chats.title" class="ov-chats">
          <div role="row" class="gt-head hd">
            <span role="columnheader">{{ m.ov.chats.platformCol }}</span>
            <span role="columnheader">{{ m.ov.chats.chat }}</span>
            <span role="columnheader">{{ m.ov.chats.latest }}</span>
            <span role="columnheader">{{ m.ov.chats.route }}</span>
            <span
              role="columnheader"
              class="right"
              :aria-sort="sortByMessages ? 'descending' : 'none'"
              ><button
                type="button"
                class="ov-sort"
                :class="{ on: sortByMessages }"
                @click="sortByMessages = !sortByMessages"
              >
                {{ m.ov.chats.messages }} {{ sortByMessages ? '↓' : '↕' }}
              </button></span
            >
            <span role="columnheader">{{ m.ov.chats.summary }}</span>
            <span role="columnheader">{{ m.ov.chats.pending }}</span>
            <span role="columnheader">{{ m.ov.chats.activity }}</span>
          </div>
          <div
            v-for="chat in shown"
            :key="chat.adapterId + chat.chatId"
            role="row"
            class="gt-row rw"
          >
            <span role="cell" class="line ov-cell-line">
              <span
                class="dot"
                :class="'act-' + activity(chat).tone"
                :title="activity(chat).title"
              />
              <span class="tg tone-outline">{{
                platformName(chat.platform)
              }}</span>
            </span>
            <span role="cell" class="cell-col">
              <span class="line">
                <NuxtLink :to="chatPath(chat)" class="tr1 label ov-chat-link">{{
                  chat.title ?? chat.chatId
                }}</NuxtLink>
                <span
                  v-if="chat.threadId"
                  class="tg small tone-neutral"
                  :title="m.ov.chats.topic(chat.threadId)"
                  >{{ chat.threadId }}</span
                >
              </span>
              <span class="line ov-gap2">
                <span class="mono tr1 muted ov-id" :title="chat.chatId">{{
                  chat.chatId
                }}</span>
                <CopyIcon
                  small
                  :label="m.ov.chats.copyId"
                  :text="chat.chatId"
                />
              </span>
            </span>
            <span role="cell" class="cell-col">
              <span v-if="chat.activeTasks.length" class="line">
                <span class="tg tone-run">{{
                  m.ov.chats.running(chat.activeTasks.length)
                }}</span>
                <NuxtLink
                  v-if="chat.activeTasks[0]?.currentTool"
                  :to="taskPath(chat.activeTasks[0].id)"
                  class="tr1 small-link"
                  >{{ m.ov.chats.now }}
                  <span class="mono">{{
                    chat.activeTasks[0].currentTool
                  }}</span>
                  →</NuxtLink
                >
              </span>
              <span v-else-if="chat.preview" class="tr1"
                ><span v-if="chat.preview.sender" class="muted"
                  >{{ chat.preview.sender }} · </span
                >{{ chat.preview.text }}</span
              >
              <span v-else class="muted">—</span>
            </span>
            <span role="cell" class="cell-col">
              <span class="label">{{ chat.route.agentId ?? '—' }}</span>
              <span class="tr1 sub"
                ><span class="mono ov-impl">{{ routeLine(chat).model }}</span
                ><template v-for="part in routeLine(chat).rest" :key="part">
                  · {{ part }}</template
                ></span
              >
            </span>
            <span role="cell" class="right num">{{
              number(chat.messageCount)
            }}</span>
            <span
              role="cell"
              class="mono ov-cell-line"
              :class="{
                muted:
                  !chat.summary || chat.summary.throughSeq === chat.latestSeq,
              }"
              >{{ summaryText(chat) }}</span
            >
            <span role="cell"
              ><span v-if="chat.pendingApprovals" class="tg tone-warn">{{
                chat.pendingApprovals
              }}</span
              ><span v-else class="muted">—</span></span
            >
            <span role="cell" class="muted">{{
              chat.lastActivity && now
                ? ago(chat.lastActivity, now, locale)
                : '—'
            }}</span>
          </div>
        </div>
      </div>
      <template v-if="shown.length && phone">
        <div
          v-for="chat in shown"
          :key="chat.adapterId + chat.chatId"
          class="rw ov-chat-card"
        >
          <span class="line">
            <span class="dot" :class="'act-' + activity(chat).tone" />
            <NuxtLink :to="chatPath(chat)" class="tr1 strong ov-chat-link">{{
              chat.title ?? chat.chatId
            }}</NuxtLink>
            <span v-if="chat.threadId" class="tg small tone-neutral">{{
              chat.threadId
            }}</span>
            <span class="grow" />
            <span v-if="chat.pendingApprovals" class="tg tone-warn">{{
              m.nav.pendingShort(chat.pendingApprovals)
            }}</span>
            <span class="sub nowrap">{{
              chat.lastActivity && now
                ? ago(chat.lastActivity, now, locale)
                : '—'
            }}</span>
          </span>
          <span class="line">
            <span class="tg small tone-outline">{{
              platformName(chat.platform)
            }}</span>
            <span class="mono tr1 muted ov-id">{{ chat.chatId }}</span>
          </span>
          <span v-if="chat.activeTasks.length" class="line">
            <span class="tg tone-run">{{
              m.ov.chats.running(chat.activeTasks.length)
            }}</span>
            <NuxtLink
              v-if="chat.activeTasks[0]?.currentTool"
              :to="taskPath(chat.activeTasks[0].id)"
              class="small-link"
              >{{ m.ov.chats.now }}
              <span class="mono">{{ chat.activeTasks[0].currentTool }}</span>
              →</NuxtLink
            >
          </span>
          <span v-else-if="chat.preview" class="tr1"
            ><span v-if="chat.preview.sender" class="muted"
              >{{ chat.preview.sender }} · </span
            >{{ chat.preview.text }}</span
          >
          <span class="tr1 sub"
            >{{ chat.route.agentId ?? '—' }} ·
            <span class="mono ov-impl">{{ routeLine(chat).model }}</span> ·
            {{ m.ov.chats.messagesShort(number(chat.messageCount)) }} ·
            {{ m.ov.chats.summaryShort(summaryText(chat)) }}</span
          >
        </div>
      </template>
      <div v-if="shown.length" class="line wrap ov-pager">
        <span class="meta">{{
          m.ov.chats.page(Math.min(page, pages), pages, chats.length, perPage)
        }}</span>
        <span class="grow" />
        <button
          type="button"
          class="bt"
          :class="{ 'tall-phone': phone }"
          :disabled="page <= 1"
          @click="page = Math.max(1, page - 1)"
        >
          {{ m.ops.prev }}
        </button>
        <button
          type="button"
          class="bt"
          :class="{ 'tall-phone': phone }"
          :disabled="page >= pages"
          @click="page = Math.min(pages, page + 1)"
        >
          {{ m.ops.next }}
        </button>
      </div>
      <div v-if="data.chats.length < data.totals.chats" class="ov-limited meta">
        {{
          m.ov.chats.limited(
            number(data.chats.length),
            number(data.totals.chats),
          )
        }}
      </div>
      <div v-if="!shown.length" class="emp ov-chats-empty">
        <MessageSquareText :size="40" :stroke-width="1.5" aria-hidden="true" />
        <template v-if="filtered">
          <strong>{{ m.ov.chats.noMatch }}</strong>
          <button type="button" class="bt pri" @click="clearFilters">
            {{ m.ops.clearFilters }}
          </button>
        </template>
        <template v-else>
          <strong>{{ m.ov.chats.none }}</strong>
          <div class="ov-empty-text">{{ m.ov.chats.noneBody }}</div>
        </template>
      </div>
    </section>
  </template>
</template>

<style scoped>
.ov-stack {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.ov-stats {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 12px;
}
.ov-stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 12px 14px;
  color: var(--fg);
}
.ov-stat:hover {
  text-decoration: none;
  background: var(--hover);
}
.ov-stat-label {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--muted);
  font-size: 12px;
  line-height: 16px;
  font-weight: 500;
}
.ov-stat strong {
  font-size: 24px;
  line-height: 32px;
  font-weight: 600;
}
.bg-neutral {
  background: var(--neutral);
}
.bg-run {
  background: var(--run);
}
.bg-bad {
  background: var(--bad);
}
.bg-warn {
  background: var(--warn);
}
.ov-compact {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
  padding: 10px 14px;
}
.ov-allok {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--ok);
  font-weight: 600;
}
.ov-compact-text {
  flex: 1 1 240px;
  min-width: 0;
}
.ov-h2 {
  font-size: 14px;
  line-height: 20px;
  font-weight: 600;
}
.ov-health-head {
  border-bottom: 0;
}
.ov-collapse {
  height: 24px;
}
.ov-url {
  max-width: 440px;
  gap: 2px;
}
.ov-gap6 {
  gap: 6px;
}
.ov-gap4 {
  gap: 4px;
}
.ov-gap2 {
  gap: 2px;
}
.ov-gap12 {
  gap: 4px 12px;
}
.ov-name {
  flex: 0 0 100px;
  font-weight: 500;
}
.ov-down {
  font-weight: 600;
}
.ov-tag {
  min-width: 48px;
  justify-content: center;
}
.ov-endpoint {
  gap: 2px 8px;
}
.ov-endpoint-url {
  flex: 0 1 280px;
}
.ov-indent {
  padding-left: 108px;
}
pre.ov-indent {
  margin-left: 108px;
  padding-left: 12px;
}
.ov-failure {
  flex: 0 1 auto;
  color: var(--fg);
}
.ov-check {
  grid-column: 2;
  gap: 2px;
  padding-top: 6px;
}
.ov-records {
  gap: 4px 10px;
}
.ov-bar {
  flex: 0 1 240px;
  min-width: 120px;
  height: 6px;
  overflow: hidden;
  border-radius: 3px;
  background: var(--line);
}
.ov-bar span {
  display: block;
  height: 6px;
  background: var(--run);
}
.ov-split {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 16px;
}
.ov-main {
  flex: 2 1 720px;
}
.ov-side {
  flex: 1 1 380px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.ov-side-skel {
  flex: 1 1 380px;
  min-width: 0;
}
.ov-pad {
  padding: 14px;
}
.ov-agents {
  min-width: 860px;
}
.ov-agents :is(.gt-head, .gt-row) {
  grid-template-columns:
    minmax(150px, 1.4fr) minmax(128px, 1fr) 150px 104px 64px 64px
    minmax(108px, 1fr);
}
.ov-impl {
  font-size: 11px;
  line-height: 16px;
}
.ov-cell-line {
  line-height: 20px;
  min-height: 20px;
}
.ov-cli {
  font-size: 11px;
  line-height: 16px;
}
.ov-cli > .mono {
  white-space: nowrap;
}
.ov-cli-note {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  font-size: 12px;
  line-height: 16px;
  overflow-wrap: anywhere;
}
.ov-cli-note svg {
  flex: 0 0 auto;
  margin-top: 1px;
}
.ov-agents .ov-cli-note {
  padding: 0 14px 8px;
}
.strong {
  font-weight: 700;
}
.ov-agent-recent {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 0 14px 10px;
}
.ov-agent-task {
  gap: 8px;
  color: var(--fg);
}
.ov-agent-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 14px;
}
.tall-touch {
  min-height: 32px;
}
.small-link {
  font-size: 12px;
  line-height: 16px;
  font-weight: 500;
}
.ov-recent-row {
  display: grid;
  grid-template-columns: 72px minmax(0, 1fr) auto;
  column-gap: 10px;
  row-gap: 1px;
  padding: 8px 14px;
}
.ov-span2 {
  grid-column: 2 / 4;
}
.ov-recent-empty {
  padding: 24px 16px;
}
.ov-toolbar {
  gap: 6px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--line);
}
.ov-search {
  flex: 1 1 220px;
  max-width: 300px;
}
.ov-select {
  position: relative;
}
.ov-select select {
  position: absolute;
  inset: 0;
  opacity: 0;
  cursor: pointer;
}
.ov-chats {
  min-width: 1120px;
}
.ov-chats :is(.gt-head, .gt-row) {
  grid-template-columns:
    96px minmax(190px, 1.3fr) minmax(220px, 1.6fr) minmax(170px, 1.1fr)
    84px 132px 56px 84px;
}
.ov-chat-link {
  color: var(--fg);
}
.ov-id {
  font-size: 11px;
  line-height: 16px;
}
.act-fresh {
  background: var(--ok);
}
.act-today {
  background: var(--neutral);
}
.act-none {
  box-shadow: inset 0 0 0 2px var(--muted);
}
.ov-sort {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--muted);
  font-size: 11px;
  line-height: 16px;
  font-weight: 500;
  cursor: pointer;
}
.ov-sort.on {
  color: var(--primary-text);
}
.ov-chat-card {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 10px 14px;
}
.nowrap {
  white-space: nowrap;
}
.ov-pager {
  gap: 8px;
  padding: 8px 14px;
  border-top: 1px solid var(--line);
}
.ov-limited {
  padding: 8px 14px;
  border-top: 1px solid var(--line);
}
.ov-chats-empty {
  padding: 48px 16px;
}
.ov-empty-text {
  max-width: 420px;
}
.ov-after {
  padding: 40px 16px;
}
.ov-skel-stat {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
}
.ov-skel-line {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px;
}
.ov-skel-row {
  display: flex;
  align-items: center;
  gap: 24px;
  padding: 14px;
  border-top: 1px solid var(--line);
}
.ov-skel-recent {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border-top: 1px solid var(--line);
}
.sk.tall {
  height: 22px;
}
.sk.tag {
  height: 20px;
}
/* Skeleton bar widths from the design's loading state. */
.w30 {
  width: 30%;
}
.w32 {
  width: 32%;
}
.w34 {
  width: 34%;
}
.w38 {
  width: 38%;
}
.w40 {
  width: 40%;
}
.w48 {
  width: 48%;
}
.w52 {
  width: 52%;
}
.w55 {
  width: 55%;
}
.w60 {
  width: 60%;
}
.w62 {
  width: 62%;
}
.w66 {
  width: 66%;
}
.w71 {
  width: 71%;
}
.w40px {
  width: 40px;
}
.w48px {
  width: 48px;
}
.w56px {
  width: 56px;
}
.w60px {
  width: 60px;
}
.w64px {
  width: 64px;
}
.w72px {
  width: 72px;
}
.w96px {
  width: 96px;
}
.grow {
  flex: 1;
}
@media (max-width: 720px) {
  .ov-stack {
    gap: 12px;
  }
  .ov-stats {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .ov-stats > :nth-child(5) {
    grid-column: 1 / -1;
  }
  .ov-split,
  .ov-side {
    gap: 12px;
  }
  .ov-indent,
  pre.ov-indent {
    padding-left: 0;
    margin-left: 0;
  }
  .ov-search {
    max-width: none;
  }
  .ov-check {
    grid-column: 1;
  }
}
</style>
