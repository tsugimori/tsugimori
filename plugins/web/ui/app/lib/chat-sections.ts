/**
 * The chat details column's sections, top to bottom, each with whether it is
 * open until the viewer opens or closes it. The approvals, schedules and the
 * chat's state come first; memory and standing grants, which are long and
 * read less often, go last and start folded (#133).
 */
export const chatSections = [
  { id: 'pend', open: true },
  { id: 'done', open: true },
  { id: 'sched', open: true },
  { id: 'room', open: true },
  { id: 'agent', open: true },
  { id: 'recent', open: true },
  { id: 'mem', open: false },
  { id: 'grant', open: false },
] as const;

export type ChatSectionId = (typeof chatSections)[number]['id'];

/** The browser storage key of the sections the viewer opened or closed. */
export const chatSectionsKey = 'tsugimori.chat.sections';

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>;

/**
 * Which sections are open: the stored choice of this browser, else the
 * default. Storage that is missing, blocked or holds something else gives the
 * defaults.
 */
export function readSections(
  storage: Storage | undefined,
): Record<ChatSectionId, boolean> {
  let stored: unknown;
  try {
    stored = JSON.parse(storage?.getItem(chatSectionsKey) ?? 'null');
  } catch {
    // Blocked or malformed storage: the defaults hold.
  }
  const saved =
    stored && typeof stored === 'object'
      ? (stored as Record<string, unknown>)
      : {};
  return Object.fromEntries(
    chatSections.map(({ id, open }) => [
      id,
      typeof saved[id] === 'boolean' ? saved[id] : open,
    ]),
  ) as Record<ChatSectionId, boolean>;
}

/** Keeps the open sections in this browser; a storage failure only loses the choice. */
export function writeSections(
  storage: Storage | undefined,
  open: Record<ChatSectionId, boolean>,
) {
  try {
    storage?.setItem(chatSectionsKey, JSON.stringify(open));
  } catch {
    // Private windows or full storage: the choice lasts until the page closes.
  }
}
