<script setup lang="ts">
import type {
  AdminChatDetails,
  AdminConversation,
  AdminPerson,
  AdminSchedule,
  AdminStandingGrant,
} from '@tsugimori/plugin-sdk';

import { ChevronDown, ChevronRight, Copy } from '@lucide/vue';

import type { ChatWriteFailure } from '../composables/useChatFeedback.ts';

import {
  chatTasksHref,
  platformName,
  taskHref,
  taskState,
  taskTone,
} from '../lib/chat.ts';
import { dateTime } from '../lib/time.ts';

/**
 * The chat's details column: pending approvals, schedules, standing grants,
 * memory, agent settings, the chat and its latest tasks. The owner also
 * decides approvals, pauses, resumes and cancels schedules, revokes grants
 * and switches the allowlist here; a viewer sees no controls.
 */
const props = defineProps<{
  conversation: AdminConversation;
  details: AdminChatDetails;
}>();
const { m, now, owner, zone } = useConsole();
const feedback = useChatFeedback();
const w = computed(() => m.value.chat.write);
const at = (value: number) =>
  dateTime(value, zone.value, now.value || Date.now());
const t = computed(() => m.value.chat);
const chat = computed(() => props.conversation.chat);

/* Owner writes: one inline result per control, a toast for each outcome. */
const failures = ref<
  Record<string, { failure: ChatWriteFailure; title: string } | undefined>
>({});
const busy = ref<Record<string, boolean>>({});
const ref_ = computed(() => ({
  adapter: chat.value.adapterId,
  chat: chat.value.chatId,
}));
async function act<T>(
  key: string,
  path: string,
  body: unknown,
  ok: (data: T) => { sub?: string; title: string },
  failed: (failure: ChatWriteFailure) => { sub?: string; title: string },
) {
  if (busy.value[key]) return;
  busy.value[key] = true;
  failures.value[key] = undefined;
  const result = await feedback.write<T>(path, body);
  busy.value[key] = false;
  if (result.ok) {
    const { title, sub } = ok(result.data);
    feedback.toast(true, title, sub);
    return;
  }
  const toast = failed(result.failure);
  failures.value[key] = {
    failure: result.failure,
    title: result.failure.reason,
  };
  feedback.toast(
    false,
    toast.title,
    'sub' in toast ? toast.sub : result.failure.reason,
  );
}

/* Pending approvals */
const argsOpen = ref<Record<string, boolean>>({});
type Approval = NonNullable<AdminConversation['approvals']>[number];
const requesterName = (approval: Approval) =>
  approval.requesterDisplay || approval.requester;
/** The action with what it asks for, such as `schedule.create 排程提醒`. */
const actionName = (approval: Approval) =>
  approval.actionLabel
    ? `${approval.action} ${approval.actionLabel}`
    : approval.action;
/** A failed decision: the reason in the title, split when the catalog splits it. */
function decisionFailed(
  verb: (reason: string) => string,
  failure: ChatWriteFailure,
) {
  const split = w.value.errorsToast[failure.code];
  return split
    ? { title: verb(split[0]), sub: split[1] }
    : { title: verb(failure.reason), sub: undefined };
}
/** An approval that an owner-authorized re-trigger asked for, decided only here. */
function fromRetrigger(approval: Approval) {
  return props.conversation.messages.some(
    ({ trigger }) =>
      trigger?.reason === 'manual' &&
      trigger.ownerAuthorized === true &&
      trigger.taskId === approval.taskId,
  );
}
function approve(approval: Approval) {
  void act(
    'a:' + approval.id,
    '/api/chat/approval',
    { id: approval.id, decision: 'approve' },
    () => {
      decided(approval.id);
      return {
        title: w.value.pending.approved(actionName(approval)),
        sub: `${requesterName(approval)} · ${chat.value.title ?? chat.value.chatId}`,
      };
    },
    (failure) => decisionFailed(w.value.pending.approveFailed, failure),
  );
}
function reject(approval: Approval) {
  const p = w.value.pending;
  feedback.ask({
    title: p.confirmTitle,
    body: [
      {
        text: p.confirmBody(
          requesterName(approval),
          approval.action,
          approval.actionLabel,
          chat.value.title ?? chat.value.chatId,
        ),
      },
      {
        text: fromRetrigger(approval) ? p.confirmNoteRetrigger : p.confirmNote,
        muted: true,
      },
    ],
    ok: p.reject,
    cancel: w.value.cancel,
    run: () =>
      void act(
        'a:' + approval.id,
        '/api/chat/approval',
        { id: approval.id, decision: 'deny' },
        () => {
          decided(approval.id);
          return {
            title: p.rejected(actionName(approval)),
            sub: p.rejectedSub(requesterName(approval)),
          };
        },
        (failure) => decisionFailed(p.rejectFailed, failure),
      ),
  });
}
const pending = computed(() =>
  (props.conversation.approvals ?? []).filter(
    ({ status }) => status === 'pending',
  ),
);

/*
 * Recently decided approvals, collapsed until opened. An approval the owner
 * just decided here opens the list and is marked at its top.
 */
const recentOpen = ref(false);
const justDecided = ref<string>();
function decided(id: string) {
  justDecided.value = id;
  recentOpen.value = true;
}
const decidedList = computed(() => {
  const list = props.conversation.recentApprovals ?? [];
  const hot = list.find(({ id }) => id === justDecided.value);
  return hot ? [hot, ...list.filter((item) => item !== hot)] : list;
});
/** Who decided it: you in the console, a person in the chat, or nobody. */
function decider(approval: Approval) {
  const r = t.value.decided;
  if (approval.decidedVia === 'console')
    return owner.value ? r.you : r.ownerInConsole;
  if (!approval.decidedBy) return '—';
  return approval.decidedByDisplay || approval.decidedBy;
}
/** When it ended, with where or how it ended. */
function decidedAt(approval: Approval) {
  const r = t.value.decided;
  const time = approval.decidedAt ?? approval.expiresAt;
  const when = time ? at(time) : '—';
  if (approval.decidedVia === 'chat') return r.inChat(when);
  if (approval.decidedVia === 'console') return when;
  if (approval.status === 'expired') return r.expiredAt(when);
  if (approval.status === 'cancelled') return r.withdrawnAt(when);
  return when;
}
const recentTone = (status: string) =>
  status === 'approved' ? 'ok' : status === 'denied' ? 'bad' : 'neutral';

/* Schedules */
const live = computed(() =>
  (props.conversation.schedules ?? []).filter(({ status }) =>
    ['active', 'paused'].includes(status),
  ),
);
const ended = computed(() =>
  (props.conversation.schedules ?? []).filter(
    ({ status }) => !['active', 'paused'].includes(status),
  ),
);
const endedOpen = ref(false);
function toggleSchedule(schedule: AdminSchedule) {
  const s = w.value.schedules;
  const pause = schedule.status === 'active';
  void act(
    's:' + schedule.id,
    '/api/chat/schedule',
    { id: schedule.id, action: pause ? 'pause' : 'resume' },
    () => ({
      title: pause ? s.paused(schedule.title) : s.resumed(schedule.title),
    }),
    () => ({
      title: pause
        ? s.pauseFailed(schedule.title)
        : s.resumeFailed(schedule.title),
    }),
  );
}
function cancelSchedule(schedule: AdminSchedule) {
  const s = w.value.schedules;
  feedback.ask({
    title: s.confirmTitle,
    body: [
      { text: `「${schedule.title}」` },
      { text: s.confirmNote, muted: true },
    ],
    ok: s.cancel,
    cancel: s.keep,
    run: () =>
      void act(
        's:' + schedule.id,
        '/api/chat/schedule',
        { id: schedule.id, action: 'cancel' },
        () => ({ title: s.cancelled(schedule.title), sub: s.cancelledSub }),
        () => ({ title: s.cancelFailed(schedule.title) }),
      ),
  });
}
const who = (person: AdminPerson) => {
  const name = person.display || person.userId;
  return person.owner ? t.value.schedules.owner(name) : name;
};
function target(schedule: AdminSchedule) {
  const { chatId, threadId, title } = schedule.target;
  const place =
    chatId === schedule.chatId ? t.value.schedules.thisChat : title || chatId;
  return place + (threadId ? t.value.schedules.thread(threadId) : '');
}
function approver(schedule: AdminSchedule) {
  const approval = schedule.deliveryApproval;
  if (!approval) return t.value.schedules.noApproval(who(schedule.createdBy));
  if (approval.revoked) return t.value.schedules.revoked;
  return who(approval.by) + (approval.at ? ' · ' + at(approval.at) : '');
}

/* Standing grants: file grants, then this chat's schedule delivery approvals. */
function grantKind(grant: AdminStandingGrant) {
  const g = t.value.grants;
  if (grant.kind === 'egress') return g.egress;
  if (grant.kind === 'package')
    return grant.scope === 'global' ? g.packageBase : g.package;
  if (grant.system) return g.system;
  return grant.scope === 'global' ? g.operatorGlobal : g.operator;
}
const groups = computed(() =>
  (['global', 'chat'] as const).map((scope) => {
    const files = props.details.grants
      .filter((grant) => grant.scope === scope)
      .map((grant) => ({
        key: `${grant.kind}:${grant.manager ?? ''}:${grant.name}:${grant.system ?? ''}`,
        kind: grantKind(grant),
        who:
          grant.kind === 'package'
            ? grant.manager
            : grant.kind === 'operator'
              ? grant.person
                ? (grant.person.display ?? undefined)
                : t.value.grants.everyone
              : undefined,
        code:
          grant.kind === 'operator' ? (grant.person?.userId ?? '') : grant.name,
        items: grant.items,
        grant: grant as AdminStandingGrant | undefined,
        scheduleId: undefined as string | undefined,
        extra: undefined as string | undefined,
        by: grant.granted
          ? who(grant.granted.by) + ' · ' + at(grant.granted.at)
          : t.value.grants.unknown,
      }));
    const schedules =
      scope === 'chat'
        ? live.value
            .filter(
              ({ deliveryApproval }) =>
                deliveryApproval && !deliveryApproval.revoked,
            )
            .map((schedule) => ({
              key: 'schedule:' + schedule.id,
              kind: t.value.grants.schedule,
              who: schedule.title,
              code: 'schedule.delivery',
              items: undefined,
              grant: undefined,
              scheduleId: schedule.id,
              extra: t.value.grants.target(target(schedule)),
              by: approver(schedule),
            }))
        : [];
    return {
      scope,
      title: scope === 'global' ? t.value.grants.global : t.value.grants.chat,
      note:
        scope === 'global'
          ? t.value.grants.globalScope
          : t.value.grants.chatScope,
      none:
        scope === 'global'
          ? t.value.grants.globalNone
          : t.value.grants.chatNone,
      tag:
        scope === 'global' ? t.value.grants.allChats : t.value.grants.thisChat,
      items: [...files, ...schedules],
    };
  }),
);

function grantLabel(grant: AdminStandingGrant) {
  if (grant.kind !== 'operator') return grant.name;
  if (!grant.person) return t.value.grants.everyone;
  return grant.person.display || grant.person.userId;
}
function revoke(grant: AdminStandingGrant) {
  const g = w.value.grants;
  const label = grantLabel(grant);
  const key = `g:${grant.kind}:${grant.scope}:${grant.manager ?? ''}:${grant.name}`;
  const global = grant.scope === 'global';
  const kind = grantKind(grant);
  const where = global
    ? g.allChats
    : `「${chat.value.title ?? chat.value.chatId}」`;
  const confirm =
    grant.kind === 'operator'
      ? {
          title: global
            ? g.confirmGlobalOperator(label)
            : g.confirmOperator(label),
          body: [
            {
              text: g.operatorItems(
                label,
                grant.person &&
                  `${grant.person.adapterId}:${grant.person.userId}`,
                where,
                grant.items ?? [],
              ),
            },
            {
              text: [
                global ? g.globalNote : '',
                g.schedulesNote(grant.schedules ?? 0),
                g.undone,
              ]
                .filter(Boolean)
                .join(''),
              muted: true,
            },
          ],
        }
      : {
          title: global ? g.confirmGlobal(label) : g.confirmOther(label),
          body: [
            {
              text: `${kind}：${grant.manager ? grant.manager + ' ' : ''}${label} · ${where}`,
            },
            {
              text:
                (global
                  ? g.globalNote + g.globalOther(label)
                  : g.otherNote(label)) + g.undone,
              muted: true,
            },
          ],
        };
  feedback.ask({
    ...confirm,
    ok: g.revoke,
    cancel: w.value.cancel,
    run: () =>
      void act<{ paused?: number }>(
        key,
        '/api/chat/grant',
        {
          ...ref_.value,
          kind: grant.kind,
          scope: grant.scope,
          name: grant.person?.userId ?? grant.name,
          ...(grant.manager && { manager: grant.manager }),
          ...(grant.system && { system: true }),
          ...(grant.person && { personAdapterId: grant.person.adapterId }),
        },
        (data) => ({
          title:
            grant.kind === 'operator'
              ? g.revokedOperator(label, data.paused ?? 0)
              : g.revoked(label),
        }),
        (failure) => ({
          title: failure.code === 'notFound' ? g.failed(label) : failure.reason,
          sub: failure.code === 'notFound' ? '' : undefined,
        }),
      ),
  });
}
const grantKey = (grant: AdminStandingGrant) =>
  `g:${grant.kind}:${grant.scope}:${grant.manager ?? ''}:${grant.name}`;

/* Allowlist */
const logOpen = ref(false);
function toggleAllowlist() {
  const a = w.value.allowlist;
  const add = !props.details.allowlisted;
  void act<{ cancelled?: number }>(
    'allowlist',
    '/api/chat/allowlist',
    { ...ref_.value, allowlisted: add },
    (data) =>
      add
        ? { title: a.added, sub: a.addedSub }
        : { title: a.removed(data.cancelled ?? 0) },
    () => ({ title: a.failed }),
  );
}

/* Memory */
const peopleOpen = ref<string>();
const summary = computed(() => {
  const { summary, latestSeq } = chat.value;
  if (!latestSeq) return;
  const through = summary?.throughSeq ?? 0;
  return {
    text: `#${through} / #${latestSeq}`,
    pct: Math.round((through / latestSeq) * 100),
    left: latestSeq - through,
    at: summary?.updatedAt ? at(summary.updatedAt) : null,
  };
});

/* Agent and chat */
const route = computed(() => chat.value.route);
const trigger = computed(() => {
  const a = t.value.agent;
  if (chat.value.kind === 'dm') return a.dm;
  if (chat.value.triggerMode === 'always') return a.always;
  if (chat.value.triggerMode === 'off') return a.triggerOff;
  return a.mention;
});
const fast = computed(() =>
  ['fast', 'priority'].includes(route.value.serviceTier ?? '')
    ? t.value.agent.on
    : t.value.agent.off,
);
function copyId() {
  void navigator.clipboard.writeText(chat.value.chatId);
}

/* Latest tasks */
const recent = computed(() =>
  [...props.conversation.tasks]
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 5)
    .map((task) => ({
      task,
      state: taskState(task),
      text:
        props.conversation.messages.find(({ seq }) => seq === task.sourceSeq)
          ?.text ?? task.id,
    })),
);
const unreadable = computed(() =>
  props.details.unreadable
    .map((source) => t.value.details.sources[source] ?? source)
    .join(' · '),
);
</script>

<template>
  <div class="chat-side">
    <p v-if="details.unreadable.length" class="notice warn small" role="status">
      {{ t.details.unreadable(unreadable) }}
    </p>

    <section id="ch-pend" class="card" aria-labelledby="ch-pend-h">
      <div class="card-head">
        <h2 id="ch-pend-h">{{ t.pending.title }}</h2>
        <span v-if="pending.length" class="badge tone-warn">{{
          pending.length
        }}</span>
      </div>
      <p class="chat-side-hint">
        {{ owner ? w.pending.hint : w.pending.viewerHint }}
      </p>
      <div
        v-for="approval in pending"
        :key="approval.id"
        class="chat-side-item"
      >
        <span class="chat-pend-what">
          <code class="mono">{{ approval.action }}</code>
          <span v-if="approval.actionLabel" class="chat-pend-label">{{
            approval.actionLabel
          }}</span>
        </span>
        <span v-if="fromRetrigger(approval)" class="chat-note-box">{{
          w.pending.retrigger(requesterName(approval))
        }}</span>
        <dl class="chat-dl">
          <dt>{{ t.pending.requester }}</dt>
          <dd>{{ approval.requesterDisplay || approval.requester }}</dd>
          <dt>{{ t.pending.requested }}</dt>
          <dd>
            {{ approval.requestedAt ? at(approval.requestedAt) : '—' }} ·
            <NuxtLink :to="taskHref(approval.taskId)" class="mono">{{
              approval.taskId
            }}</NuxtLink>
          </dd>
          <dt>{{ t.pending.expires }}</dt>
          <dd>
            {{ approval.expiresAt ? at(approval.expiresAt) : t.pending.never }}
          </dd>
          <dt>{{ t.pending.args }}</dt>
          <dd>
            <button
              v-if="approval.args"
              type="button"
              class="chat-link small"
              :aria-expanded="Boolean(argsOpen[approval.id])"
              @click="argsOpen[approval.id] = !argsOpen[approval.id]"
            >
              <ChevronRight
                :size="12"
                aria-hidden="true"
                :class="{ 'chat-rot90': argsOpen[approval.id] }"
              />
              {{ argsOpen[approval.id] ? t.pending.hide : t.pending.show }}
            </button>
            <span v-else class="muted">{{ t.pending.noArgs }}</span>
          </dd>
          <dt>{{ t.pending.scope }}</dt>
          <dd>
            <button
              type="button"
              class="chat-link small"
              :aria-expanded="Boolean(argsOpen['scope:' + approval.id])"
              @click="
                argsOpen['scope:' + approval.id] =
                  !argsOpen['scope:' + approval.id]
              "
            >
              <ChevronRight
                :size="12"
                aria-hidden="true"
                :class="{ 'chat-rot90': argsOpen['scope:' + approval.id] }"
              />
              <code class="chat-code fg">{{ approval.resource.type }}</code>
            </button>
          </dd>
          <template v-if="approval.failureReason">
            <dt>{{ t.pending.failure }}</dt>
            <dd class="text-bad">{{ approval.failureReason }}</dd>
          </template>
          <template v-if="approval.imagePath">
            <dt>{{ t.pending.image }}</dt>
            <dd class="mono wrap-any small">{{ approval.imagePath }}</dd>
          </template>
        </dl>
        <pre v-if="argsOpen[approval.id]" class="chat-pre">{{
          approval.args
        }}</pre>
        <pre v-if="argsOpen['scope:' + approval.id]" class="chat-pre">{{
          JSON.stringify(approval.resource, null, 2)
        }}</pre>
        <ChatWriteError
          v-if="failures['a:' + approval.id]"
          :failure="failures['a:' + approval.id]!.failure"
          :title="failures['a:' + approval.id]!.title"
        />
        <div v-if="owner && !failures['a:' + approval.id]" class="chat-actions">
          <button
            type="button"
            class="chat-btn primary"
            :disabled="busy['a:' + approval.id]"
            @click="approve(approval)"
          >
            {{ w.pending.approve }}
          </button>
          <button
            type="button"
            class="chat-btn bad"
            :disabled="busy['a:' + approval.id]"
            @click="reject(approval)"
          >
            {{ w.pending.reject }}
          </button>
        </div>
      </div>
      <p v-if="!pending.length" class="chat-side-empty">{{ t.pending.none }}</p>
    </section>

    <section id="ch-done" class="card" aria-labelledby="ch-done-h">
      <h2 id="ch-done-h" class="chat-done-h">
        <button
          type="button"
          class="chat-xp chat-done-xp"
          :aria-expanded="recentOpen"
          aria-controls="ch-done-list"
          @click="recentOpen = !recentOpen"
        >
          <span>{{ t.decided.title(decidedList.length) }}</span>
          <span class="grow" />
          <ChevronDown
            :size="12"
            aria-hidden="true"
            :class="{ 'chat-rot': recentOpen }"
          />
        </button>
      </h2>
      <div v-if="recentOpen" id="ch-done-list" class="chat-done-list">
        <div
          v-for="approval in decidedList"
          :key="approval.id"
          class="chat-done"
          :class="{ hot: approval.id === justDecided }"
        >
          <span class="row chat-top">
            <span class="grow chat-done-what">
              <code class="mono">{{ approval.action }}</code>
              <span v-if="approval.actionLabel" class="small muted">{{
                approval.actionLabel
              }}</span>
            </span>
            <StatusBadge
              v-if="approval.id === justDecided"
              :text="t.decided.justNow"
              tone="primary"
            />
            <StatusBadge
              :text="t.decided.result[approval.status] ?? approval.status"
              :tone="recentTone(approval.status)"
              :title="'status: ' + approval.status"
            />
          </span>
          <span class="small muted"
            >{{ t.decided.requester }}
            <span class="fg">{{ requesterName(approval) }}</span> ·
            {{ t.decided.by }}
            <span class="fg">{{ decider(approval) }}</span> ·
            {{ decidedAt(approval) }}</span
          >
        </div>
        <p v-if="!decidedList.length" class="chat-side-empty">
          {{ t.decided.none }}
        </p>
      </div>
    </section>

    <section id="ch-sched" class="card" aria-labelledby="ch-sched-h">
      <div class="card-head">
        <h2 id="ch-sched-h">{{ t.schedules.title }}</h2>
        <span v-if="live.length" class="small muted">{{ live.length }}</span>
      </div>
      <div
        v-for="schedule in live"
        :id="'sched-' + schedule.id"
        :key="schedule.id"
        class="chat-side-item"
      >
        <span class="row chat-top">
          <span class="grow label">{{ schedule.title }}</span>
          <StatusBadge
            :text="t.schedules.status[schedule.status] ?? schedule.status"
            :tone="schedule.status === 'active' ? 'ok' : 'neutral'"
          />
        </span>
        <span class="small muted"
          >{{ t.schedules.next }}
          <b class="chat-strong">{{
            schedule.nextDueAt
              ? at(schedule.nextDueAt)
              : schedule.status === 'paused'
                ? t.schedules.paused
                : t.schedules.never
          }}</b>
          · {{ t.schedules.last }}
          {{
            schedule.lastRun ? at(schedule.lastRun) : t.schedules.never
          }}</span
        >
        <dl class="chat-dl">
          <dt>{{ t.schedules.rule }}</dt>
          <dd>
            <code class="chat-code fg">{{ schedule.kind }}</code>
            {{ schedule.when }}
          </dd>
          <dt>{{ t.schedules.target }}</dt>
          <dd>{{ target(schedule) }}</dd>
          <dt>{{ t.schedules.approver }}</dt>
          <dd>{{ approver(schedule) }}</dd>
        </dl>
        <span
          v-if="schedule.deliveryApproval?.revoked"
          class="small text-warn"
          >{{ t.schedules.revokedNote }}</span
        >
        <ChatWriteError
          v-if="failures['s:' + schedule.id]"
          :failure="failures['s:' + schedule.id]!.failure"
          :title="failures['s:' + schedule.id]!.title"
        />
        <div v-if="owner" class="chat-actions">
          <button
            type="button"
            class="chat-btn"
            :disabled="busy['s:' + schedule.id]"
            @click="toggleSchedule(schedule)"
          >
            {{
              schedule.status === 'active'
                ? w.schedules.pause
                : w.schedules.resume
            }}
          </button>
          <button
            type="button"
            class="chat-btn bad"
            :disabled="busy['s:' + schedule.id]"
            @click="cancelSchedule(schedule)"
          >
            {{ w.schedules.cancel }}
          </button>
        </div>
      </div>
      <p v-if="!live.length" class="chat-side-empty bordered">
        {{ t.schedules.none }}
      </p>
      <div class="chat-xp-wrap">
        <button
          type="button"
          class="chat-xp"
          :aria-expanded="endedOpen"
          @click="endedOpen = !endedOpen"
        >
          <span>{{ t.schedules.ended }}</span>
          <span class="muted">{{ ended.length }}</span>
          <span class="grow" />
          <ChevronDown
            :size="12"
            aria-hidden="true"
            :class="{ 'chat-rot': endedOpen }"
          />
        </button>
        <div v-if="endedOpen" class="chat-xp-body">
          <div v-for="schedule in ended" :key="schedule.id" class="chat-ended">
            <span class="row chat-top">
              <span class="grow">{{ schedule.title }}</span>
              <StatusBadge
                :text="t.schedules.status[schedule.status] ?? schedule.status"
                :tone="
                  schedule.status === 'done'
                    ? 'ok'
                    : schedule.status === 'failed'
                      ? 'bad'
                      : 'neutral'
                "
              />
            </span>
            <span class="small muted"
              ><code class="chat-code">{{ schedule.status }}</code> ·
              <code class="chat-code">{{ schedule.kind }}</code> ·
              {{
                schedule.lastRun
                  ? t.schedules.lastRun(at(schedule.lastRun))
                  : schedule.when
              }}</span
            >
            <span v-if="schedule.failureReason" class="small text-bad">{{
              t.schedules.failure(schedule.failureReason)
            }}</span>
          </div>
          <span v-if="!ended.length" class="small muted">{{
            t.schedules.noEnded
          }}</span>
        </div>
      </div>
    </section>

    <section id="ch-grant" class="card" aria-labelledby="ch-grant-h">
      <div class="card-head">
        <h2 id="ch-grant-h">{{ t.grants.title }}</h2>
        <span v-if="!owner" class="aside">{{ w.grants.viewerHint }}</span>
      </div>
      <div v-for="group in groups" :key="group.scope" class="chat-grant-group">
        <span class="row chat-base">
          <b class="small">{{ group.title }}</b>
          <span class="small muted">{{ group.items.length }}</span>
          <span class="grow" />
          <span class="tiny muted">{{ group.note }}</span>
        </span>
        <div v-for="item in group.items" :key="item.key" class="chat-grant">
          <span class="row chat-top">
            <span class="grow chat-grant-name">
              <span class="tiny muted">{{ item.kind }}</span>
              <span class="row">
                <span v-if="item.who" class="label">{{ item.who }}</span>
                <span class="mono wrap-any label">{{ item.code }}</span>
              </span>
            </span>
            <span class="badge chat-outline chat-mini">{{ group.tag }}</span>
          </span>
          <span v-if="item.items" class="small"
            >{{ t.grants.items }}
            <code
              v-for="value in item.items"
              :key="value"
              class="chat-code fg"
              >{{ value }}</code
            ></span
          >
          <span v-if="item.extra" class="small">{{ item.extra }}</span>
          <span class="small muted">{{ t.grants.by(item.by) }}</span>
          <ChatWriteError
            v-if="item.grant && failures[grantKey(item.grant)]"
            :failure="failures[grantKey(item.grant)]!.failure"
            :title="failures[grantKey(item.grant)]!.title"
          />
          <div v-if="owner && item.grant" class="chat-actions">
            <button
              type="button"
              class="chat-btn bad"
              :disabled="busy[grantKey(item.grant)]"
              @click="revoke(item.grant)"
            >
              {{ w.grants.revoke }}
            </button>
          </div>
          <span v-if="owner && item.scheduleId" class="small muted row">
            {{ w.grants.toSchedule }}
            <a :href="'#sched-' + item.scheduleId">{{ w.grants.pause }}</a>
            <a :href="'#sched-' + item.scheduleId">{{ w.grants.cancel }}</a>
          </span>
        </div>
        <span v-if="!group.items.length" class="small muted">{{
          group.none
        }}</span>
      </div>
    </section>

    <section class="card" aria-labelledby="ch-mem">
      <div class="card-head">
        <h2 id="ch-mem">{{ t.memorySection.title }}</h2>
        <span class="aside">{{ t.details.readOnly }}</span>
      </div>
      <div class="chat-mem">
        <span class="row chat-base">
          <b class="small">{{ t.memorySection.global }}</b>
          <span class="small muted">{{ details.memory.global.length }}</span>
          <span class="grow" />
          <span class="tiny muted">{{ t.memorySection.globalScope }}</span>
        </span>
        <ul v-if="details.memory.global.length" class="chat-notes">
          <li v-for="(note, index) in details.memory.global" :key="index">
            {{ note }}
          </li>
        </ul>
        <span v-else class="small muted">{{ t.memorySection.globalNone }}</span>
      </div>
      <div class="chat-mem bordered">
        <span class="row chat-base">
          <b class="small">{{ t.memorySection.chat }}</b>
          <span class="small muted">{{ details.memory.chat.length }}</span>
          <span class="grow" />
          <span class="tiny muted">{{ t.memorySection.chatScope }}</span>
        </span>
        <ul v-if="details.memory.chat.length" class="chat-notes">
          <li v-for="(note, index) in details.memory.chat" :key="index">
            {{ note }}
          </li>
        </ul>
        <span v-else class="small muted">{{ t.memorySection.chatNone }}</span>
      </div>
      <div class="chat-mem bordered">
        <b class="small">{{ t.memorySection.people }}</b>
        <div v-for="person in details.members" :key="person.userId">
          <button
            type="button"
            class="chat-person"
            :aria-expanded="peopleOpen === person.userId"
            @click="
              peopleOpen =
                peopleOpen === person.userId ? undefined : person.userId
            "
          >
            <span class="chat-avatar small-av av-neutral" aria-hidden="true">{{
              [...(person.display || person.userId)][0]
            }}</span>
            <span class="grow">{{ person.display || person.userId }}</span>
            <span class="small muted">{{
              m.chat.memory.count(person.memory.length)
            }}</span>
            <ChevronDown
              :size="12"
              aria-hidden="true"
              :class="{ 'chat-rot': peopleOpen === person.userId }"
            />
          </button>
          <template v-if="peopleOpen === person.userId">
            <ul v-if="person.memory.length" class="chat-notes indent">
              <li v-for="(note, index) in person.memory" :key="index">
                {{ note }}
              </li>
            </ul>
            <span v-else class="small muted chat-indent">{{
              m.chat.memory.none
            }}</span>
          </template>
        </div>
        <span v-if="!details.members.length" class="small muted">{{
          t.memorySection.peopleNone
        }}</span>
      </div>
      <div class="chat-mem bordered">
        <span class="row chat-base">
          <b class="small">{{ t.memorySection.summary }}</b>
          <span class="grow" />
          <b v-if="summary" class="small">{{
            t.memorySection.covered(summary.pct)
          }}</b>
        </span>
        <template v-if="summary">
          <span class="mono">{{ summary.text }}</span>
          <progress
            class="chat-progress"
            max="100"
            :value="summary.pct"
            :aria-label="t.memorySection.summaryLabel"
          />
          <span class="small muted">{{
            t.memorySection.summaryNote(summary.left, summary.at)
          }}</span>
        </template>
        <span v-else class="small muted">{{
          t.memorySection.summaryNone
        }}</span>
      </div>
      <p class="chat-side-note">{{ t.memorySection.note }}</p>
    </section>

    <section class="card">
      <div class="card-head">
        <h2>{{ t.agent.title }}</h2>
      </div>
      <dl class="chat-sd">
        <dt>{{ t.agent.agent }}</dt>
        <dd>
          <b>{{ route.agentId ?? '—' }}</b>
          <span v-if="route.isDefault" class="muted">
            · {{ t.agent.default }}</span
          >
        </dd>
        <dt>{{ t.agent.model }}</dt>
        <dd class="mono">{{ route.model ?? '—' }}</dd>
        <dt>{{ t.agent.thinking }}</dt>
        <dd>
          {{
            route.thinking
              ? (t.agent.levels[route.thinking] ?? route.thinking)
              : '—'
          }}
        </dd>
        <dt>{{ t.agent.fast }}</dt>
        <dd>{{ fast }}</dd>
        <dt>{{ t.agent.trigger }}</dt>
        <dd>{{ trigger }}</dd>
      </dl>
    </section>

    <section id="ch-room" class="card">
      <div class="card-head">
        <h2>{{ t.room.title }}</h2>
      </div>
      <dl class="chat-sd">
        <dt>{{ t.room.platform }}</dt>
        <dd>{{ platformName(chat.platform) }}</dd>
        <dt>{{ t.room.id }}</dt>
        <dd class="row nowrap-row">
          <span class="mono chat-ellipsis" :title="chat.chatId">{{
            chat.chatId
          }}</span>
          <button
            type="button"
            class="chat-icon"
            :aria-label="t.room.copyId"
            :title="t.room.copyId"
            @click="copyId"
          >
            <Copy :size="13" aria-hidden="true" />
          </button>
        </dd>
        <dt>{{ t.room.topic }}</dt>
        <dd>{{ chat.threadId ?? '—' }}</dd>
        <dt>{{ t.room.allowlist }}</dt>
        <dd class="row chat-top nowrap-row">
          <span class="grow">{{
            details.allowlisted ? w.allowlist.on : w.allowlist.off
          }}</span>
          <button
            v-if="owner"
            type="button"
            class="chat-switch"
            role="switch"
            :aria-checked="details.allowlisted"
            :aria-label="w.allowlist.label"
            :disabled="busy.allowlist"
            @click="toggleAllowlist"
          >
            <span />
          </button>
        </dd>
        <dt>{{ t.room.messages }}</dt>
        <dd>{{ chat.messageCount }}</dd>
      </dl>
      <div v-if="failures.allowlist" class="chat-room-err">
        <ChatWriteError
          :failure="failures.allowlist.failure"
          :title="w.allowlist.failed"
        />
      </div>
      <div class="chat-xp-wrap">
        <button
          type="button"
          class="chat-xp"
          :aria-expanded="logOpen"
          @click="logOpen = !logOpen"
        >
          <span>{{ w.allowlist.log }}</span>
          <span class="muted">{{ details.allowlistLog.length }}</span>
          <span class="grow" />
          <ChevronDown
            :size="12"
            aria-hidden="true"
            :class="{ 'chat-rot': logOpen }"
          />
        </button>
        <div v-if="logOpen" class="chat-xp-body">
          <div
            v-for="(entry, index) in details.allowlistLog"
            :key="index"
            class="chat-log"
          >
            <span class="muted">{{ at(entry.at) }}</span>
            <span>
              <span
                ><b>{{ entry.added ? w.allowlist.add : w.allowlist.remove }}</b>
                · {{ w.allowlist.by(who(entry.by), entry.source) }}</span
              >
              <span class="muted">{{
                w.allowlist.cancelled(entry.cancelledApprovals)
              }}</span>
            </span>
          </div>
          <span v-if="!details.allowlistLog.length" class="small muted">{{
            w.allowlist.none
          }}</span>
        </div>
      </div>
    </section>

    <section class="card">
      <div class="card-head">
        <h2>{{ t.recent.title }}</h2>
        <NuxtLink :to="chatTasksHref(chat)" class="aside">{{
          t.recent.all
        }}</NuxtLink>
      </div>
      <NuxtLink
        v-for="item in recent"
        :key="item.task.id"
        :to="taskHref(item.task.id)"
        class="chat-recent"
      >
        <StatusBadge
          :text="m.chat.taskStatus[item.state] ?? item.task.status"
          :tone="taskTone(item.state)"
        />
        <span class="chat-room-preview grow">{{ item.text }}</span>
        <span class="small muted nowrap">{{ at(item.task.createdAt) }}</span>
      </NuxtLink>
      <p v-if="!recent.length" class="chat-side-empty">{{ t.recent.none }}</p>
    </section>
  </div>
</template>
