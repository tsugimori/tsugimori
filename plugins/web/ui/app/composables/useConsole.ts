import type { AdminWorkspace } from '@tsugimori/plugin-sdk';

import { getJson } from '../lib/api.ts';
import { reloadEvents } from '../lib/events.ts';
import { messages } from '../lib/i18n.ts';

export type Workspace = AdminWorkspace & { role?: 'owner' | 'viewer' };

/**
 * Shared console state: the workspace (locale, time zone, the requester's
 * role), its message catalog, a clock, and a counter that rises with each
 * live event that changes page data (see `reloadEvents`), so pages can
 * reload it.
 */
export function useConsole() {
  const workspace = useState<Workspace>('workspace', () => ({
    locale: 'en',
    timezone: 'UTC',
  }));
  const now = useState<number>('clock', () => 0);
  const dataEvents = useState<number>('data-events', () => 0);
  const m = computed(() => messages(workspace.value.locale));
  const owner = computed(() => workspace.value.role === 'owner');
  const locale = computed(() => workspace.value.locale);
  const zone = computed(() => workspace.value.timezone);
  /** A chat platform's name for display; "the chat" when unknown. */
  const platform = (name: string | null | undefined) =>
    name || m.value.chatFallback;
  return {
    locale,
    m,
    now,
    owner,
    platform,
    dataEvents,
    workspace,
    zone,
  };
}

let started = false;

/** Starts the clock, loads the workspace and listens for live events, once. */
export function startConsole() {
  const { dataEvents, now, workspace } = useConsole();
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
  // The browser reconnects on its own; a reconnect may have missed events, so
  // it counts as one.
  for (const kind of reloadEvents)
    source.addEventListener(kind, () => dataEvents.value++);
  // The pending approval count in the navigation follows approval events.
  let timer: ReturnType<typeof setTimeout> | undefined;
  for (const kind of ['approval', 'reset'])
    source.addEventListener(kind, () => {
      clearTimeout(timer);
      timer = setTimeout(loadWorkspace, 500);
    });
}
