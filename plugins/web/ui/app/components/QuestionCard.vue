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

function answer(action: 'accept' | 'change', option?: string) {
  void write.send('/api/develop/answer', {
    ticketId: props.question.ticketId,
    n: props.question.n,
    action: option === undefined ? action : 'option',
    ...(action === 'change' && { text: text.value.trim() }),
    ...(option !== undefined && { option }),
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
    <ol v-if="question.options" class="proposal options">
      <li v-for="(option, index) in question.options" :key="option.label">
        <span class="option-label">({{ option.label }})</span>
        <div>
          <span v-if="index === 0" class="muted small">{{
            m.side.proposal
          }}</span>
          <MarkdownText :text="option.text" />
        </div>
      </li>
    </ol>
    <div v-else-if="question.proposal" class="proposal">
      <span class="muted small">{{ m.side.proposal }}</span>
      <MarkdownText :text="question.proposal" />
    </div>
    <template v-if="question.status === 'open'">
      <div v-if="owner && write.sent.value" class="sent-state actions">
        {{ m.sent }}
      </div>
      <template v-else-if="owner">
        <div class="actions">
          <template v-if="question.options">
            <Button
              v-for="(option, index) in question.options"
              :key="option.label"
              size="small"
              class="option-button"
              :severity="index === 0 ? undefined : 'secondary'"
              :outlined="index !== 0"
              :label="m.side.option(option.label, option.short, index === 0)"
              :disabled="write.sending.value"
              @click="answer('accept', option.label)"
            />
          </template>
          <Button
            v-else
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
