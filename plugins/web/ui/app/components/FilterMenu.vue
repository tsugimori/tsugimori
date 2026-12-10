<script setup lang="ts" generic="T extends string | number | null">
/** A filter button that opens a list of choices, such as "Status: All ▾". */
const props = defineProps<{
  label: string;
  options: {
    count?: number;
    /** A short code before the label, such as a ticket number. */
    code?: string;
    label: string;
    /** Draws a divider before this option. */
    separated?: boolean;
    value: T;
  }[];
}>();
const model = defineModel<T>({ required: true });
const { m } = useConsole();
const open = ref(false);
const root = useTemplateRef<HTMLElement>('root');
const current = computed(
  () => props.options.find(({ value }) => value === model.value)?.label ?? '',
);

function pick(value: T) {
  model.value = value;
  open.value = false;
}
function outside(event: MouseEvent) {
  if (!root.value?.contains(event.target as Node)) open.value = false;
}
watch(open, (value) => {
  if (value) document.addEventListener('click', outside);
  else document.removeEventListener('click', outside);
});
onBeforeUnmount(() => document.removeEventListener('click', outside));
</script>

<template>
  <div ref="root" class="filter-menu" @keydown.escape="open = false">
    <button
      type="button"
      class="filter-button"
      :aria-expanded="open"
      aria-haspopup="listbox"
      @click="open = !open"
    >
      {{ m.jobs.filter(label, current) }} ▾
    </button>
    <div v-if="open" class="filter-list" role="listbox" :aria-label="label">
      <template v-for="option in options" :key="String(option.value)">
        <div v-if="option.separated" class="filter-divider" />
        <button
          type="button"
          role="option"
          :aria-selected="option.value === model"
          @click="pick(option.value)"
        >
          <span v-if="option.code" class="mono muted">{{ option.code }}</span>
          <span class="grow truncate">{{ option.label }}</span>
          <span v-if="option.count !== undefined" class="muted">{{
            option.count
          }}</span>
        </button>
      </template>
    </div>
  </div>
</template>
