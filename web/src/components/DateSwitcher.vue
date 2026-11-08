<script setup lang="ts">
import { t } from '@/locale'
import { computed, ref } from 'vue'
import { addDays, dateLabel, isValidDate, todayLocal } from '@/lib/date'

const props = defineProps<{ date: string }>()
const emit = defineEmits<{ change: [date: string] }>()

const picker = ref<HTMLInputElement | null>(null)
const isToday = computed(() => props.date === todayLocal())

function openPicker(): void {
  const input = picker.value
  if (!input) {
    return
  }
  // showPicker opens the native date picker where supported; otherwise focus the input.
  if (typeof input.showPicker === 'function') {
    try {
      input.showPicker()
      return
    } catch {
      // Not allowed in this context; fall through.
    }
  }
  input.focus()
  input.click()
}

function onPicked(event: Event): void {
  const value = (event.target as HTMLInputElement).value
  if (isValidDate(value)) {
    emit('change', value)
  }
}
</script>

<template>
  <div class="date-switcher">
    <button type="button" class="btn btn-icon" :aria-label="t('Previous day')" @click="emit('change', addDays(date, -1))">←</button>
    <button type="button" class="label btn btn-icon" data-test="date-label" @click="openPicker">
      {{ dateLabel(date) }}
      <span v-if="dateLabel(date) !== date" class="muted small">{{ date }}</span>
    </button>
    <input ref="picker" class="native-picker" type="date" :value="date" :aria-label="t('Pick a date')" @change="onPicked" />
    <button v-if="!isToday" type="button" class="btn btn-small" @click="emit('change', todayLocal())">{{ t('Today') }}</button>
    <button type="button" class="btn btn-icon" :aria-label="t('Next day')" @click="emit('change', addDays(date, 1))">→</button>
  </div>
</template>

<style scoped>
.date-switcher {
  position: relative;
  display: flex;
  align-items: center;
  gap: var(--space-1);
  margin-bottom: var(--space-3);
}

.label {
  flex: 1;
  flex-direction: column;
  gap: 0;
  font-size: var(--font-large);
  font-weight: 600;
}

.small {
  font-size: var(--font-small);
  font-weight: 400;
}

/* The native input stays in the page so its picker can open, but is not shown. */
.native-picker {
  position: absolute;
  left: 50%;
  bottom: 0;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
}
</style>
