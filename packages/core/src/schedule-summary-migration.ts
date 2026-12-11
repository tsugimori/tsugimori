import type { Config } from '@tsugimori/config';
import type { Store } from '@tsugimori/storage';

import { scheduleRepeat } from '@tsugimori/scheduler';

import type { Logger } from './hooks.ts';

import { scheduleSummary } from './approval-messages.ts';
import { conversationId } from './outbound.ts';

/** The data migration name recorded once pending schedule summaries use the sentence. */
export const scheduleSummaryMigration = 'schedule-approval-summaries';

/**
 * Rewrites the summary of each schedule approval still waiting for a decision
 * as the console's sentence of when, where, what and how often, once. Decided,
 * expired and withdrawn approvals keep the summary their card showed.
 */
export function migrateScheduleApprovalSummaries({
  locale,
  log,
  now,
  redact,
  store,
}: {
  locale: Config['locale'];
  log: Logger;
  now: number;
  redact: (text: string) => string;
  store: Store;
}) {
  if (store.dataMigrationApplied(scheduleSummaryMigration)) return;
  let converted = 0;
  // Only current approvals; earlier ones are not listed.
  for (const approval of store.listApprovals(now, 0)) {
    const continuation = approval.continuation;
    if (approval.status !== 'pending' || continuation?.kind !== 'schedule')
      continue;
    const { ownerReviewDestination, schedule } = continuation.change;
    const { action, nextDueAt, trigger } = schedule;
    if (nextDueAt === null || trigger.kind === 'condition') continue;
    const target = store.resolveChat({
      adapterId: schedule.adapterId,
      chatId: conversationId(schedule.target),
    });
    const summary = scheduleSummary({
      cardChat: approval,
      // As when the card was made: the destination of a request from another chat stays private.
      hideDestination:
        target.chatId !== store.resolveChat(schedule).chatId ||
        Boolean(ownerReviewDestination),
      locale,
      schedule: {
        content: action.kind === 'message' ? action.text : action.prompt,
        dueAt: nextDueAt,
        kind: action.kind,
        repeat: trigger.kind === 'once' ? undefined : scheduleRepeat(trigger),
        target,
        timezone: schedule.timezone,
        until: trigger.kind === 'once' ? undefined : trigger.until,
      },
      store,
    });
    if (store.setPendingApprovalSummary(approval.id, redact(summary)))
      converted++;
  }
  store.recordDataMigration(scheduleSummaryMigration, now);
  log({
    level: 'info',
    event: 'approval.schedule_summaries_migrated',
    reason: `${converted} pending schedule approval summaries rewritten`,
  });
}
