import type { Messages } from './i18n.ts';

/** The two groups of the main navigation. */
export type NavGroup = 'ops' | 'dev';

/** A count from the workspace shown as a badge next to an entry. */
export type NavBadge = 'pendingApprovals';

export interface NavEntry {
  /** Shows the workspace count as a badge while it is above zero. */
  badge?: NavBadge;
  group: NavGroup;
  label: (m: Messages) => string;
  to: string;
}

/**
 * Every console page in the main navigation, in display order. Adding a page
 * is one entry here.
 */
export const navEntries: readonly NavEntry[] = [
  { group: 'ops', to: '/overview', label: (m) => m.nav.overview },
  { group: 'ops', to: '/tasks', label: (m) => m.nav.tasks },
  {
    group: 'ops',
    to: '/chats',
    label: (m) => m.nav.chats,
    badge: 'pendingApprovals',
  },
  { group: 'dev', to: '/develop', label: (m) => m.nav.develop },
  { group: 'dev', to: '/jobs', label: (m) => m.nav.jobs },
  { group: 'dev', to: '/runners', label: (m) => m.nav.runnerPage },
];

/** The entry of a path; task detail pages belong to the task list. */
export function navEntry(path: string) {
  const match = (to: string) => path === to || path.startsWith(to + '/');
  return (
    navEntries.find(({ to }) => match(to)) ??
    (match('/task') ? navEntries.find(({ to }) => to === '/tasks') : undefined)
  );
}

declare module '#app' {
  interface PageMeta {
    /** `ops` pages use the full-width layout of the #103 console pages. */
    shell?: 'ops';
  }
}
