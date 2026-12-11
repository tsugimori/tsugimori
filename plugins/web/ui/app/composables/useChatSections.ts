import type { ChatSectionId } from '../lib/chat-sections.ts';

import { readSections, writeSections } from '../lib/chat-sections.ts';

/** This browser's storage, or nothing when the browser blocks it. */
function storage() {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** Shared by every chat, so a section stays as the viewer left it. */
const open = ref(readSections(undefined));
let loaded = false;

/**
 * Which chat details sections are open, kept in this browser's storage and
 * the same for every chat. The stored choice loads once the page is mounted,
 * so the first render matches the server's.
 */
export function useChatSections() {
  onMounted(() => {
    if (loaded) return;
    loaded = true;
    open.value = readSections(storage());
  });
  function set(id: ChatSectionId, value: boolean) {
    if (open.value[id] === value) return;
    open.value = { ...open.value, [id]: value };
    writeSections(storage(), open.value);
  }
  return {
    open: readonly(open),
    set,
    toggle: (id: ChatSectionId) => set(id, !open.value[id]),
  };
}
