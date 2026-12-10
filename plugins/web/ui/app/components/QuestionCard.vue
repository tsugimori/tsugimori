<script setup lang="ts">
import type { DevelopQuestion } from '@tsugimori/plugin-sdk';

import { ago, duration } from '../lib/time.ts';

const props = defineProps<{
  question: DevelopQuestion;
  /** Shows the ticket title, as the list's side column does. */
  showTicket?: boolean;
  /** Tells a viewer where to answer, as the ticket page does. */
  viewerHint?: boolean;
}>();
const emit = defineEmits<{ sent: [id: string] }>();
const { locale, m, now, owner, platform } = useConsole();
const changing = ref(false);
const text = ref('');
const write = useWrite(() => emit('sent', props.question.id));
const waited = computed(() =>
  now.value ? duration(now.value - props.question.createdAt, locale.value) : '',
);

function answer(action: 'accept' | 'change') {
  void write.send('/api/develop/answer', {
    ticketId: props.question.ticketId,
    n: props.question.n,
    action,
    ...(action === 'change' && { text: text.value.trim() }),
  });
}
</script>

<template>
  <div>
    <div class="meta">
      <NuxtLink :to="`/develop/${question.ticketId}`" class="id">{{
        question.id
      }}</NuxtLink>
      <StatusBadge
        v-if="question.category"
        tone="neutral"
        :text="m.category[question.category] ?? question.category"
      />
      <StatusBadge
        v-if="question.status !== 'open'"
        :tone="question.status === 'answered' ? 'warn' : 'ok'"
        :text="m.questionStatus[question.status]"
      />
      <span v-if="showTicket" class="wrap-any">{{ question.ticketTitle }}</span>
      <span v-if="showTicket && waited">· {{ m.side.waited(waited) }}</span>
      <span v-else-if="now">· {{ ago(question.createdAt, now, locale) }}</span>
    </div>
    <MarkdownText class="label" :text="question.text" />
    <div v-if="question.proposal" class="proposal">
      <span class="muted small">{{ m.side.proposal }}</span>
      <MarkdownText :text="question.proposal" />
    </div>
    <template v-if="question.status === 'open'">
      <div v-if="owner && write.sent.value" class="sent-state actions">
        {{ m.sent }}
      </div>
      <template v-else-if="owner">
        <div class="actions">
          <Button
            size="small"
            :label="m.side.accept"
            :disabled="write.sending.value || !question.proposal"
            @click="answer('accept')"
          />
          <Button
            size="small"
            severity="secondary"
            outlined
            :label="m.side.change"
            :disabled="write.sending.value"
            :aria-expanded="changing"
            @click="changing = !changing"
          />
          <OpenPlatform
            :url="question.link"
            :platform="question.platformName"
          />
        </div>
        <div v-if="changing" class="answer-box">
          <Textarea
            v-model="text"
            rows="3"
            auto-resize
            :placeholder="m.side.changePlaceholder"
            :aria-label="m.side.changePlaceholder"
          />
          <div class="row">
            <Button
              size="small"
              :label="write.sending.value ? m.sending : m.send"
              :disabled="write.sending.value || !text.trim()"
              @click="answer('change')"
            />
            <Button
              size="small"
              text
              :label="m.cancel"
              @click="changing = false"
            />
          </div>
        </div>
        <div v-if="write.failure.value" class="write-error" role="alert">
          {{ write.failure.value }}
        </div>
      </template>
      <div v-else class="actions">
        <span v-if="viewerHint" class="muted small">{{
          m.ticket.answerIn(platform(question.platformName), question.id)
        }}</span>
        <OpenPlatform :url="question.link" :platform="question.platformName" />
      </div>
    </template>
  </div>
</template>
