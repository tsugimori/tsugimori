import type { AdminWorkspace } from '@tsugimori/plugin-sdk';

import { getJson } from '../lib/api.ts';
import { messages } from '../lib/i18n.ts';

export type Workspace = AdminWorkspace & { role?: 'owner' | 'viewer' };

/**
 * Shared console state: the workspace (locale, time zone, the requester's
 * role), its message catalog, a clock, and a counter that rises with each
 * task event so pages can reload their data.
 */
export type Connection = 'live' | 'reconnecting' | 'offline';

export function useConsole() {
  const workspace = useState<Workspace>('workspace', () => ({
    locale: 'en',
    timezone: 'UTC',
  }));
  const now = useState<number>('clock', () => 0);
  const taskEvents = useState<number>('task-events', () => 0);
  /** The live event stream: open, retrying, or down for over 30 seconds. */
  const connection = useState<Connection>('connection', () => 'reconnecting');
  const m = computed(() => messages(workspace.value.locale));
  const owner = computed(() => workspace.value.role === 'owner');
  const locale = computed(() => workspace.value.locale);
  const zone = computed(() => workspace.value.timezone);
  /** A chat platform's name for display; "the chat" when unknown. */
  const platform = (name: string | null | undefined) =>
    name || m.value.chatFallback;
  return {
    connection,
    locale,
    m,
    now,
    owner,
    platform,
    taskEvents,
    workspace,
    zone,
  };
}

let started = false;

/** Starts the clock, loads the workspace and listens for task events, once. */
export function startConsole() {
  const { connection, now, taskEvents, workspace } = useConsole();
  if (started || import.meta.server) return;
  started = true;
  now.value = Date.now();
  setInterval(() => (now.value = Date.now()), 15_000);
  const loadWorkspace = () =>
    void getJson<Workspace>('/api/workspace')
      .then((value) => (workspace.value = value))
      .catch((error: unknown) =>
        console.warn('Console workspace request failed', error),
      );
  loadWorkspace();
  const source = new EventSource('/api/events');
  let offline: ReturnType<typeof setTimeout> | undefined;
  source.addEventListener('open', () => {
    clearTimeout(offline);
    offline = undefined;
    connection.value = 'live';
  });
  // The browser retries on its own; a long outage shows as offline.
  source.addEventListener('error', () => {
    if (connection.value !== 'offline') connection.value = 'reconnecting';
    offline ??= setTimeout(() => (connection.value = 'offline'), 30_000);
  });
  // A reconnect may have missed events, so it counts as one.
  for (const kind of ['task', 'reset'])
    source.addEventListener(kind, () => taskEvents.value++);
  // The pending approval count in the navigation follows approval events.
  let timer: ReturnType<typeof setTimeout> | undefined;
  for (const kind of ['approval', 'reset'])
    source.addEventListener(kind, () => {
      clearTimeout(timer);
      timer = setTimeout(loadWorkspace, 500);
    });
}
