<script setup lang="ts">
import { TriangleAlert } from '@lucide/vue';

import type { ApiError } from '../lib/api.ts';

import { dateTime } from '../lib/time.ts';

/** A failed load on the /develop pages, which keep the #60 design. */
const props = defineProps<{ error: ApiError }>();
const emit = defineEmits<{ retry: [] }>();
const { m, zone } = useConsole();
const copied = ref(false);
const message = computed(
  () => m.value.error.keys[props.error.key] ?? m.value.error.keys.internal!,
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
  <div class="card error-box" role="alert">
    <div class="card-body">
      <div class="notice bad">
        <TriangleAlert :size="16" aria-hidden="true" />
        <div class="grow">
          <strong>{{ m.error.title }}</strong>
          <div>{{ message }}</div>
        </div>
      </div>
      <dl>
        <dt>{{ m.error.status }}</dt>
        <dd>{{ error.status || m.error.network }}</dd>
        <dt>{{ m.error.path }}</dt>
        <dd>GET {{ error.path }}</dd>
        <dt>{{ m.error.time }}</dt>
        <dd>{{ dateTime(error.at, zone) }}</dd>
      </dl>
      <div class="actions">
        <Button size="small" :label="m.retry" @click="emit('retry')" />
        <Button
          size="small"
          severity="secondary"
          outlined
          :label="copied ? m.copied : m.copyError"
          @click="copy"
        />
      </div>
    </div>
  </div>
</template>
