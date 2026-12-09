import type { Store, TaskRecord } from '@tsugimori/storage';

/**
 * Whether a task started from a message the gateway made itself, such as a
 * job wake-up, an update result, or a scheduled run. Those messages have no ID on the platform,
 * so nothing may reply to them there.
 */
export function startedByGateway(
  store: Pick<Store, 'triggerForTask'>,
  task: TaskRecord,
) {
  if (!task.sourceMessageId) return true;
  const reason = store.triggerForTask(task)?.reason;
  return reason === 'job' || reason === 'update' || reason === 'scheduled';
}

/**
 * The platform message a send about a task replies to: the task's source
 * message, unless it came from another chat or the gateway made it. The
 * task's own reply follows the same rule, since a scheduled turn does not
 * reply to its source.
 */
export function sourceReplyTo(
  store: Pick<Store, 'triggerForTask'>,
  task: TaskRecord,
) {
  return task.sourceChatId || startedByGateway(store, task)
    ? undefined
    : task.sourceMessageId;
}
