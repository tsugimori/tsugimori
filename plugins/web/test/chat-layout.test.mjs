import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import {
  chatSections,
  chatSectionsKey,
  readSections,
  writeSections,
} from '../ui/app/lib/chat-sections.ts';
import {
  chatKey,
  chatListFiltered,
  chatListFilters,
  chatListQuery,
  chatPage,
  chatPageSize,
  keptScrollTop,
  nearEnd,
} from '../ui/app/lib/chat.ts';

const ui = (path) =>
  readFile(new URL(`../ui/app/${path}`, import.meta.url), 'utf8');

/** A storage double, as the browser's localStorage. */
function memoryStorage(initial = {}) {
  const items = new Map(Object.entries(initial));
  return {
    items,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, String(value)),
  };
}

const chat = (index, extra = {}) => ({
  adapterId: 'telegram',
  chatId: String(index),
  title: `Chat ${index}`,
  threadId: null,
  platform: 'telegram',
  pendingApprovals: 0,
  allowlisted: true,
  ...extra,
});

test('the details column puts approvals, schedules and the chat first, memory and standing grants last', () => {
  assert.deepEqual(
    chatSections.map(({ id }) => id),
    ['pend', 'done', 'sched', 'room', 'agent', 'recent', 'mem', 'grant'],
  );
  // The order of the rendered cards follows the list.
  return ui('components/ChatDetails.vue').then((source) => {
    const order = [...source.matchAll(/<ChatSection section="(\w+)"/g)].map(
      ([, id]) => id,
    );
    assert.deepEqual(
      order,
      chatSections.map(({ id }) => id),
    );
  });
});

test('memory and standing grants start folded, the other sections open, and the viewer’s choice is kept', () => {
  // A browser without a stored choice, such as after clearing its data.
  const defaults = readSections(memoryStorage());
  assert.deepEqual(defaults, {
    pend: true,
    done: true,
    sched: true,
    room: true,
    agent: true,
    recent: true,
    mem: false,
    grant: false,
  });

  const storage = memoryStorage();
  writeSections(storage, { ...defaults, grant: true, done: false });
  assert.deepEqual(JSON.parse(storage.items.get(chatSectionsKey)), {
    ...defaults,
    grant: true,
    done: false,
  });
  // A reload reads the stored choice back.
  const reloaded = readSections(storage);
  assert.equal(reloaded.grant, true);
  assert.equal(reloaded.done, false);
  assert.equal(reloaded.mem, false);
  assert.equal(reloaded.pend, true);
});

test('unreadable or blocked storage falls back to the default sections', () => {
  const defaults = readSections(undefined);
  assert.deepEqual(
    readSections(memoryStorage({ [chatSectionsKey]: '{not json' })),
    defaults,
  );
  assert.deepEqual(
    readSections(memoryStorage({ [chatSectionsKey]: '{"mem":"no","x":1}' })),
    defaults,
  );
  const blocked = {
    getItem() {
      throw new Error('SecurityError');
    },
    setItem() {
      throw new Error('QuotaExceededError');
    },
  };
  assert.deepEqual(readSections(blocked), defaults);
  assert.doesNotThrow(() => writeSections(blocked, defaults));
});

test('every section title row is a button that folds its card', async () => {
  const source = await ui('components/ChatSection.vue');
  assert.match(source, /class="chat-xp"/);
  assert.match(source, /:aria-expanded="isOpen"/);
  assert.match(source, /@click="toggle\(section\)"/);
  assert.match(source, /v-show="isOpen"/);
});

test('list filters and sort come from the URL and go back without the defaults', () => {
  assert.deepEqual(chatListFilters({}), { sort: 'activity' });
  const pending = chatListFilters({
    platform: 'line',
    pending: '1',
    sort: 'pending',
  });
  assert.deepEqual(pending, {
    platform: 'line',
    status: 'pending',
    sort: 'pending',
  });
  assert.deepEqual(chatListQuery(pending), {
    platform: 'line',
    pending: '1',
    sort: 'pending',
  });
  const out = chatListFilters({ allow: 'out', sort: 'name' });
  assert.deepEqual(out, { status: 'out', sort: 'name' });
  assert.deepEqual(chatListQuery(out), { allow: 'out', sort: 'name' });
  assert.deepEqual(chatListQuery(chatListFilters({})), {});
  // Unknown values fall back to the defaults instead of emptying the list.
  assert.deepEqual(
    chatListFilters({ allow: 'maybe', sort: 'random', pending: 'yes' }),
    { sort: 'activity' },
  );
  // The sort is not a filter, so clearing the filters keeps it.
  assert.equal(chatListFiltered(chatListFilters({ sort: 'name' })), false);
  assert.equal(chatListFiltered(pending), true);
  assert.equal(chatListFiltered(out), true);
});

test('the list filters by platform, pending approvals and allowlist', () => {
  const chats = [
    chat(0, { platform: 'line', pendingApprovals: 2 }),
    chat(1),
    chat(2, { platform: 'line', allowlisted: false }),
    chat(3, { pendingApprovals: 1, allowlisted: false }),
  ];
  const ids = (filters) =>
    chatPage(chats, {
      filters: { sort: 'activity', ...filters },
      limit: 20,
      query: '',
    }).shown.map(({ chatId }) => chatId);
  assert.deepEqual(ids({}), ['0', '1', '2', '3']);
  assert.deepEqual(ids({ platform: 'line' }), ['0', '2']);
  assert.deepEqual(ids({ status: 'pending' }), ['0', '3']);
  assert.deepEqual(ids({ status: 'in' }), ['0', '1']);
  assert.deepEqual(ids({ status: 'out' }), ['2', '3']);
  assert.deepEqual(ids({ platform: 'line', status: 'out' }), ['2']);
  assert.deepEqual(ids({ platform: 'teams' }), []);
  // Search and filters combine.
  assert.deepEqual(
    chatPage(chats, {
      filters: { sort: 'activity', status: 'pending' },
      limit: 20,
      query: 'chat 3',
    }).shown.map(({ chatId }) => chatId),
    ['3'],
  );
});

test('the list sorts by recent activity, name or pending approvals', () => {
  // The API sends chats newest activity first.
  const chats = [
    chat(0, { title: 'beta', pendingApprovals: 1 }),
    chat(1, { title: 'Alpha 10' }),
    chat(2, { title: 'alpha 9', pendingApprovals: 3 }),
    chat(3, { title: null, chatId: 'C0ffee', pendingApprovals: 1 }),
  ];
  const ids = (sort) =>
    chatPage(chats, {
      filters: { sort },
      limit: 20,
      query: '',
      locale: 'en',
    }).shown.map(({ chatId }) => chatId);
  assert.deepEqual(ids('activity'), ['0', '1', '2', 'C0ffee']);
  assert.deepEqual(ids('name'), ['2', '1', '0', 'C0ffee']);
  // Ties keep the activity order.
  assert.deepEqual(ids('pending'), ['2', '0', 'C0ffee', '1']);
});

test('the list shows a batch at a time and keeps the selected chat', () => {
  const chats = Array.from({ length: 45 }, (_, index) => chat(index));
  const first = chatPage(chats, { limit: chatPageSize, query: '' });
  assert.equal(first.shown.length, chatPageSize);
  assert.equal(first.total, 45);
  assert.equal(first.rest, 45 - chatPageSize);
  assert.equal(chatPage(chats, { limit: 60, query: '' }).rest, 0);
  const selected = chatPage(chats, {
    limit: chatPageSize,
    query: '',
    selected: chatKey(chats[40]),
  });
  assert.equal(selected.shown.length, chatPageSize + 1);
  assert.equal(selected.shown.at(-1).chatId, '40');
  assert.equal(selected.rest, 45 - chatPageSize - 1);
});

test('the chat list loads the next batch at its end instead of a show-more button', async () => {
  const source = await ui('components/ChatList.vue');
  assert.match(source, /new IntersectionObserver/);
  assert.match(source, /limit\.value \+= chatPageSize/);
  // Opening another chat keeps the loaded batches; a new search or filter
  // starts again from the first one.
  assert.match(
    source,
    /\[query, \(\) => JSON\.stringify\(listQuery\.value\)\]/,
  );
  assert.doesNotMatch(source, /l\.more|list\.more|<button[^>]*limit/);
  // Chat links and the back link keep the filters in the URL.
  assert.match(source, /query: listQuery/);
  assert.match(
    await ui('pages/chats/[...parts].vue'),
    /path: '\/chats', query: chatListQuery\(listFilters\)/,
  );
});

test('loading older messages keeps the message in view where it was', () => {
  // 300px of older messages were added above.
  assert.equal(keptScrollTop({ scrollHeight: 2000, scrollTop: 40 }, 2300), 340);
  assert.equal(
    nearEnd({ scrollHeight: 2000, scrollTop: 1500, clientHeight: 480 }),
    true,
  );
  assert.equal(
    nearEnd({ scrollHeight: 2000, scrollTop: 900, clientHeight: 480 }),
    false,
  );
});

test('the messages scroll inside the conversation and load older pages at the top', async () => {
  const page = await ui('pages/chats/[...parts].vue');
  assert.match(page, /ref="scroller"[\s\S]*?class="chats-scroll"/);
  assert.match(page, /@scroll\.passive="onScroll"/);
  // Scrolled near the top, the next older page loads without a button.
  assert.match(page, /element\.scrollTop <= 120[\s\S]*?loadOlder\(\)/);
  assert.doesNotMatch(page, /t\.older\b/);
  // A failed page says so and offers a retry instead of failing silently.
  assert.match(page, /olderFailed\.value = true/);
  const css = await ui('assets/css/chat.css');
  assert.match(
    css,
    /\.chats-center \{[^}]*height: var\(--chats-fit, calc\(100dvh - var\(--chats-top, 0px\) - 32px\)\)/,
  );
  assert.match(css, /\.chats-scroll \{[^}]*overflow-y: auto/);
});

test('desktop chat list and details stay in view beside the conversation', async () => {
  const css = await ui('assets/css/chat.css');
  assert.match(css, /\.chat-list \{[^}]*position: sticky/);
  // An open filter menu overlaps the conversation instead of going under it.
  assert.match(css, /\.chat-list \{[^}]*z-index: 1/);
  assert.match(css, /\.chats-side-wrap \{[^}]*position: sticky/);
});

test('owner controls on the chat page stay owner-only', async () => {
  const details = await ui('components/ChatDetails.vue');
  for (const control of [
    'approve(approval)',
    'reject(approval)',
    'toggleSchedule(schedule)',
    'cancelSchedule(schedule)',
    'revoke(item.grant)',
  ]) {
    const at = details.indexOf(`@click="${control}"`);
    assert.ok(at > 0, control);
    const block = details.lastIndexOf('<div v-if="owner', at);
    assert.ok(block > 0 && at - block < 600, `${control} is owner-only`);
  }
  assert.match(
    details,
    /v-if="owner"\s+type="button"\s+class="chat-switch"[\s\S]*?@click="toggleAllowlist"/,
  );
  const page = await ui('pages/chats/[...parts].vue');
  assert.match(page, /<form\s+v-if="owner"\s+class="chats-composer"/);
});
