<script setup lang="ts">
import { computed, ref, useId } from 'vue'
import { ApiError, request } from '@/api/client'
import type { CalorieGoal, GoalBalance } from '@/api/types'
import { formatAmount } from '@/lib/nutrition'
import { t } from '@/locale'

const props = defineProps<{ balance?: GoalBalance | null }>()
const emit = defineEmits<{ changed: [] }>()

const formId = useId()
const kcalId = useId()
const startId = useId()
const kcalErrorId = useId()
const startErrorId = useId()

const editing = ref(false)
const configured = ref(false)
const busy = ref(false)
const error = ref('')
const kcalError = ref('')
const startError = ref('')
const kcalInvalid = ref(false)
const startInvalid = ref(false)
const weeklyKcal = ref<number | ''>('')
const startDate = ref('')

const deltaKind = computed<'over' | 'under' | 'on'>(() => {
  const delta = props.balance?.deltaKcal ?? 0
  return delta > 0 ? 'over' : delta < 0 ? 'under' : 'on'
})

const deltaHeading = computed(() => {
  const balance = props.balance
  if (!balance) return ''
  if (balance.deltaKcal === 0) return t('On plan')
  const label = balance.deltaKcal > 0 ? t('Over plan') : t('Under plan')
  return `${label}: ${formatAmount(Math.abs(balance.deltaKcal))} ${t('kcal')}`
})

function syncInvalid(field: 'kcal' | 'start', el: HTMLInputElement | null, fromEvent: 'input' | 'blur' | 'change' | 'invalid') {
  if (!el) return
  const invalid = !el.validity.valid
  if (fromEvent === 'input') {
    if (!invalid) {
      if (field === 'kcal') { kcalInvalid.value = false; kcalError.value = '' }
      else { startInvalid.value = false; startError.value = '' }
    }
    return
  }
  if (field === 'kcal') {
    kcalInvalid.value = invalid
    kcalError.value = invalid ? 'Enter 0.1 to 70000 kcal, with at most one decimal place.' : ''
  } else {
    startInvalid.value = invalid
    startError.value = invalid ? 'Choose a Monday.' : ''
  }
}

function closeForm() {
  editing.value = false
  error.value = ''
  kcalError.value = ''
  startError.value = ''
  kcalInvalid.value = false
  startInvalid.value = false
}

async function run(method: 'GET' | 'PUT' | 'DELETE') {
  busy.value = true
  error.value = ''
  kcalError.value = ''
  startError.value = ''
  kcalInvalid.value = false
  startInvalid.value = false
  try {
    const body = method === 'PUT' ? { weeklyKcal: weeklyKcal.value, startDate: startDate.value } : undefined
    const { data } = await request<{ goal: CalorieGoal | null }>(method, '/api/calorie-goal', body)
    if (method === 'GET') {
      configured.value = !!data.goal
      weeklyKcal.value = data.goal?.weeklyKcal ?? ''
      startDate.value = data.goal?.startDate ?? ''
      editing.value = true
    } else {
      closeForm()
      emit('changed')
    }
  } catch (e) {
    const fields = e instanceof ApiError ? e.fieldErrors : {}
    if (fields.weeklyKcal) {
      kcalInvalid.value = true
      kcalError.value = 'Enter 0.1 to 70000 kcal, with at most one decimal place.'
    }
    if (fields.startDate) {
      startInvalid.value = true
      startError.value = 'Choose a Monday.'
    }
    if (!fields.weeklyKcal && !fields.startDate) {
      error.value = 'Cannot access goal. Please try again.'
    }
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="goal" :class="{ 'goal-card': balance || editing }">
    <div v-if="balance" class="goal-summary" data-test="balance" aria-live="polite">
      <strong class="goal-delta" :class="`goal-delta--${deltaKind}`">{{ deltaHeading }}</strong>
      <p class="goal-meta muted">
        {{ t('Synced since') }} {{ balance.startDate }} · {{ t('Actual') }}: {{ formatAmount(balance.actualKcal) }} {{ t('kcal') }}
        · {{ t('Planned') }}: {{ formatAmount(balance.plannedKcal) }} {{ t('kcal') }}
      </p>
    </div>

    <div v-if="!editing" class="goal-trigger">
      <button
        type="button"
        class="btn btn-small"
        data-test="goal-settings"
        :aria-expanded="editing"
        :aria-controls="formId"
        :disabled="busy"
        @click="run('GET')"
      >
        {{ t('Weekly calorie goal') }}
      </button>
    </div>

    <form v-else :id="formId" class="goal-form" @submit.prevent="run('PUT')">
      <div class="field">
        <label :for="kcalId">{{ t('Weekly calorie goal') }} ({{ t('kcal') }})</label>
        <input
          :id="kcalId"
          v-model="weeklyKcal"
          name="weeklyKcal"
          class="input"
          :class="{ invalid: kcalInvalid }"
          type="number"
          inputmode="decimal"
          enterkeyhint="next"
          required
          min="0.1"
          max="70000"
          step="0.1"
          :disabled="busy"
          :aria-invalid="kcalInvalid ? 'true' : 'false'"
          :aria-describedby="kcalError ? kcalErrorId : undefined"
          @input="syncInvalid('kcal', $event.target as HTMLInputElement, 'input')"
          @blur="syncInvalid('kcal', $event.target as HTMLInputElement, 'blur')"
          @invalid="syncInvalid('kcal', $event.target as HTMLInputElement, 'invalid')"
        />
        <span v-if="kcalError" :id="kcalErrorId" class="field-error">{{ t(kcalError) }}</span>
      </div>

      <div class="field">
        <label :for="startId">{{ t('Start date (Monday)') }}</label>
        <input
          :id="startId"
          v-model="startDate"
          name="startDate"
          class="input"
          :class="{ invalid: startInvalid }"
          type="date"
          enterkeyhint="done"
          required
          min="0001-01-01"
          step="7"
          :disabled="busy"
          :aria-invalid="startInvalid ? 'true' : 'false'"
          :aria-describedby="startError ? startErrorId : undefined"
          @input="syncInvalid('start', $event.target as HTMLInputElement, 'input')"
          @change="syncInvalid('start', $event.target as HTMLInputElement, 'change')"
          @blur="syncInvalid('start', $event.target as HTMLInputElement, 'blur')"
          @invalid="syncInvalid('start', $event.target as HTMLInputElement, 'invalid')"
        />
        <span v-if="startError" :id="startErrorId" class="field-error">{{ t(startError) }}</span>
      </div>

      <div class="row">
        <button type="submit" class="btn btn-primary" :disabled="busy">{{ t('Save') }}</button>
        <button
          v-if="configured"
          type="button"
          class="btn btn-danger"
          data-test="disable-goal"
          :disabled="busy"
          @click="run('DELETE')"
        >
          {{ t('Disable goal') }}
        </button>
        <button type="button" class="btn" :disabled="busy" @click="closeForm">{{ t('Cancel') }}</button>
      </div>
    </form>

    <p v-if="error" class="error-text goal-error" role="alert">{{ t(error) }}</p>
  </section>
</template>

<style scoped>
.goal {
  margin-bottom: var(--space-3);
}

.goal-card {
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius);
  background: var(--color-surface);
}

.goal-summary {
  margin-bottom: var(--space-2);
}

.goal-delta {
  display: block;
  font-size: var(--font-normal);
  font-weight: 700;
}

.goal-delta--over {
  color: var(--color-danger);
}

.goal-delta--under {
  color: var(--color-accent);
}

.goal-delta--on {
  color: var(--color-text);
}

.goal-meta {
  margin: var(--space-1) 0 0;
  font-size: var(--font-small);
}

.goal-form {
  margin-top: var(--space-2);
}

.goal-form .input:user-invalid {
  border-color: var(--color-danger);
}

.goal-error {
  margin: var(--space-2) 0 0;
  font-size: var(--font-small);
}
</style>
