<script setup lang="ts">
import type { DevelopJob } from '@tsugimori/plugin-sdk';

import { duration } from '../lib/time.ts';
import { shortJobId } from '../lib/status.ts';

const props = defineProps<{
  fallbackLink: string | null;
  fallbackPlatform: string | null;
  job: DevelopJob;
}>();
const emit = defineEmits<{ sent: [id: string] }>();
const { locale, m, now, owner, platform } = useConsole();
const text = ref('');
const write = useWrite(() => emit('sent', shortJobId(props.job.id)));
const question = computed(() => props.job.question!);
const link = computed(() => question.value.link ?? props.fallbackLink);
const platformName = computed(
  () => question.value.platformName ?? props.fallbackPlatform,
);

function reply() {
  void write.send('/api/develop/job-reply', {
    jobId: props.job.id,
    text: text.value.trim(),
  });
}
</script>

<template>
  <div>
    <div class="meta">
      <StatusBadge tone="primary" :text="m.ticket.jobQuestion" />
      <span class="id">{{ shortJobId(job.id) }}</span>
      <span>{{ m.ticket.leadRunner(job.runnerId ?? '—') }}</span>
      <span v-if="now"
        >·
        {{ m.ticket.pausedFor(duration(now - question.askedAt, locale)) }}</span
      >
    </div>
    <div class="small muted wrap-any">{{ job.label }}</div>
    <MarkdownText class="label" :text="question.text" />
    <div v-if="question.options.length && !owner" class="option-list">
      <span
        v-for="option in question.options"
        :key="option"
        class="badge tone-neutral"
        >{{ option }}</span
      >
    </div>
    <template v-if="owner && write.sent.value">
      <div class="sent-state actions">{{ m.sent }}</div>
    </template>
    <template v-else-if="owner">
      <div
        v-if="question.options.length"
        class="option-list"
        role="group"
        :aria-label="m.ticket.options"
      >
        <button
          v-for="option in question.options"
          :key="option"
          type="button"
          :aria-pressed="text === option"
          @click="text = option"
        >
          {{ option }}
        </button>
      </div>
      <div class="answer-box">
        <Textarea
          v-model="text"
          rows="2"
          auto-resize
          :placeholder="m.ticket.answerPlaceholder"
          :aria-label="m.ticket.answerPlaceholder"
        />
        <div class="row">
          <Button
            size="small"
            :label="write.sending.value ? m.sending : m.send"
            :disabled="write.sending.value || !text.trim()"
            @click="reply"
          />
          <OpenPlatform :url="link" :platform="platformName" />
        </div>
        <div v-if="write.failure.value" class="write-error" role="alert">
          {{ write.failure.value }}
        </div>
      </div>
    </template>
    <div v-else class="actions">
      <span class="muted small">{{
        m.ticket.jobWaitsIn(platform(platformName))
      }}</span>
      <OpenPlatform :url="link" :platform="platformName" />
    </div>
  </div>
</template>
