/**
 * Live console events after which pages reload their data: a task's progress,
 * an approval requested or decided (it appears on the chat page and in the
 * chat list badges while its task still runs), and a reconnect, which may
 * have missed events.
 */
export const reloadEvents = ['task', 'approval', 'reset'] as const;
