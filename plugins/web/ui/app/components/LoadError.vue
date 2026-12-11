<script setup lang="ts">
import { ChevronRight, CircleAlert } from '@lucide/vue';

import type { ApiError } from '../lib/api.ts';

import { stamp } from '../lib/format.ts';
import { zoneName } from '../lib/time.ts';

/**
 * A failed load on the #103 pages: title, message, technical details, retry
 * and copy. The details are collapsible and open by default, as in the
 * Overview error state, or one muted line, as on the job and runner pages.
 */
const props = defineProps<{
  error: ApiError;
  /** Shows the technical details as one line instead of a collapsible list. */
  detailsLine?: boolean;
  /** Replaces the generic title, such as naming the chat that failed. */
  title?: string;
  /** Replaces the message for the error key, such as an explained bad filter. */
  message?: string;
}>();
const emit = defineEmits<{ retry: [] }>();
const { locale, m, zone } = useConsole();
const open = ref(true);
const copied = ref(false);
const text = computed(
  () =>
    props.message ??
    m.value.error.keys[props.error.key] ??
    m.value.error.keys.internal!,
);

async function copy() {
  const { at, key, path, status, body } = props.error;
  await navigator.clipboard.writeText(
    JSON.stringify(
      { status, path, at: new Date(at).toISOString(), error: key, body },
      null,
      2,
    ),
  );
  copied.value = true;
}
</script>

<template>
  <div class="alert" role="alert">
    <CircleAlert :size="18" aria-hidden="true" />
    <div class="body">
      <div class="title">{{ title ?? m.error.title }}</div>
      <div>{{ text }}</div>
      <div v-if="detailsLine" class="meta brk">
        {{ m.error.status }} {{ error.status || m.error.network }} ·
        {{ m.error.path }} <span class="mono">GET {{ error.path }}</span> ·
        {{ m.error.time }} {{ stamp(error.at, zone) }}
      </div>
      <div v-else>
        <button
          type="button"
          class="lk plain small"
          :aria-expanded="open"
          @click="open = !open"
        >
          <ChevronRight
            :size="12"
            aria-hidden="true"
            :class="{ rot90: open }"
          />{{ m.ops.details }}
        </button>
      </div>
      <dl v-if="!detailsLine && open">
        <dt>{{ m.error.status }}</dt>
        <dd>
          <span class="mono">{{ error.status || m.error.network }}</span><code
            v-if="error.status"
            class="cd"
            >{{ error.key }}</code
          >
        </dd>
        <dt>{{ m.error.path }}</dt>
        <dd class="brk">
          <span class="mono">GET {{ error.path }}</span>
        </dd>
        <dt>{{ m.error.time }}</dt>
        <dd>{{ stamp(error.at, zone) }} · {{ zoneName(zone, locale) }}</dd>
      </dl>
    </div>
    <div class="buttons">
      <button type="button" class="bt pri" @click="emit('retry')">
        {{ m.retry }}
      </button>
      <button type="button" class="bt" @click="copy">
        {{ copied ? m.copied : m.copyError }}
      </button>
    </div>
  </div>
</template>
