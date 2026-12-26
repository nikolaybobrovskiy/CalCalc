<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, useId } from 'vue'
import { useRouter } from 'vue-router'
import { ApiError, request } from '@/api/client'
import type { CalorieGoal, WeekdayKcal } from '@/api/types'
import { Kernel } from '@/core'
import { notifyLocalWrite } from '@/data/changes'
import { useToasts } from '@/composables/useToasts'
import { formatAmount } from '@/lib/nutrition'
import { t } from '@/locale'

type DayKey = keyof WeekdayKcal

const DAY_FIELDS: ReadonlyArray<{ key: DayKey; label: string }> = [
  { key: 'monday', label: 'Monday' },
  { key: 'tuesday', label: 'Tuesday' },
  { key: 'wednesday', label: 'Wednesday' },
  { key: 'thursday', label: 'Thursday' },
  { key: 'friday', label: 'Friday' },
  { key: 'saturday', label: 'Saturday' },
  { key: 'sunday', label: 'Sunday' },
]

function currentWeekMonday(): string {
  const now = new Date()
  const diff = (now.getDay() + 6) % 7
  now.setDate(now.getDate() - diff)
  const y = String(now.getFullYear()).padStart(4, '0')
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

const router = useRouter()
const { show } = useToasts()
const startId = useId()
const startErrorId = useId()
const fillId = useId()
const dayIds: Record<DayKey, { input: string; error: string }> = {
  monday: { input: useId(), error: useId() },
  tuesday: { input: useId(), error: useId() },
  wednesday: { input: useId(), error: useId() },
  thursday: { input: useId(), error: useId() },
  friday: { input: useId(), error: useId() },
  saturday: { input: useId(), error: useId() },
  sunday: { input: useId(), error: useId() },
}

const controller = new AbortController()
onUnmounted(() => controller.abort())

const loading = ref(true)
const loaded = ref(false)
const busy = ref(false)
const configured = ref(false)
const error = ref('')
const startDate = ref('')
const startError = ref('')
const startInvalid = ref(false)
const fillValue = ref<number | ''>('')
const daysError = ref('')

const days = reactive<Record<DayKey, number | ''>>({
  monday: '',
  tuesday: '',
  wednesday: '',
  thursday: '',
  friday: '',
  saturday: '',
  sunday: '',
})
const dayErrors = reactive<Record<DayKey, string>>({
  monday: '',
  tuesday: '',
  wednesday: '',
  thursday: '',
  friday: '',
  saturday: '',
  sunday: '',
})
const dayInvalid = reactive<Record<DayKey, boolean>>({
  monday: false,
  tuesday: false,
  wednesday: false,
  thursday: false,
  friday: false,
  saturday: false,
  sunday: false,
})

function asPlanInput() {
  const num = (v: number | '') => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  return {
    mon: num(days.monday),
    tue: num(days.tuesday),
    wed: num(days.wednesday),
    thu: num(days.thursday),
    fri: num(days.friday),
    sat: num(days.saturday),
    sun: num(days.sunday),
  }
}

const weeklyTotal = computed(() => Kernel.weeklyKcalTotal(asPlanInput()))

function clearFieldErrors(): void {
  error.value = ''
  daysError.value = ''
  startError.value = ''
  startInvalid.value = false
  for (const { key } of DAY_FIELDS) {
    dayErrors[key] = ''
    dayInvalid[key] = false
  }
}

function syncStartInvalid(el: HTMLInputElement | null, ev: 'input' | 'change' | 'blur' | 'invalid'): void {
  if (!el) return
  const invalid = !el.validity.valid
  if (ev === 'input') {
    if (!invalid) {
      startInvalid.value = false
      startError.value = ''
    }
    return
  }
  startInvalid.value = invalid
  startError.value = invalid ? 'Choose a Monday.' : ''
}

function syncDayInvalid(key: DayKey, el: HTMLInputElement | null, ev: 'input' | 'blur' | 'invalid'): void {
  if (!el) return
  const invalid = !el.validity.valid
  if (ev === 'input') {
    if (!invalid) {
      dayInvalid[key] = false
      dayErrors[key] = ''
      if (weeklyTotal.value > 0) daysError.value = ''
    }
    return
  }
  dayInvalid[key] = invalid
  dayErrors[key] = invalid ? 'Enter 0 to 10000 kcal, with at most one decimal place.' : ''
}

function fillEqually(): void {
  const raw = fillValue.value !== '' ? fillValue.value : days.monday
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Kernel.validDayKcal(raw)) {
    daysError.value = 'Enter 0 to 10000 kcal, with at most one decimal place.'
    return
  }
  daysError.value = ''
  for (const { key } of DAY_FIELDS) {
    days[key] = raw
    dayInvalid[key] = false
    dayErrors[key] = ''
  }
}

async function load(): Promise<void> {
  loading.value = true
  clearFieldErrors()
  try {
    const { data } = await request<{ goal: CalorieGoal | null }>('GET', '/api/calorie-goal', undefined, controller.signal)
    configured.value = !!data.goal
    startDate.value = data.goal?.startDate ?? currentWeekMonday()
    for (const { key } of DAY_FIELDS) {
      days[key] = data.goal ? data.goal.days[key] : ''
    }
    loaded.value = true
  } catch {
    if (!controller.signal.aborted) error.value = 'Cannot access goal. Please try again.'
  } finally {
    loading.value = false
  }
}

async function save(): Promise<void> {
  if (busy.value) return
  clearFieldErrors()
  if (!Kernel.validWeekdayPlan(asPlanInput())) {
    daysError.value = 'Weekly total must be greater than 0 kcal.'
    return
  }
  busy.value = true
  try {
    const payload = {
      days: {
        monday: days.monday,
        tuesday: days.tuesday,
        wednesday: days.wednesday,
        thursday: days.thursday,
        friday: days.friday,
        saturday: days.saturday,
        sunday: days.sunday,
      },
      startDate: startDate.value,
    }
    await request<{ goal: CalorieGoal }>('PUT', '/api/calorie-goal', payload, controller.signal)
    notifyLocalWrite()
    configured.value = true
    show('Plan saved.')
    await router.push('/')
  } catch (e) {
    const fields = e instanceof ApiError ? e.fieldErrors : {}
    let mapped = false
    if (fields.startDate) {
      startInvalid.value = true
      startError.value = 'Choose a Monday.'
      mapped = true
    }
    if (fields.days) {
      daysError.value = 'Weekly total must be greater than 0 kcal.'
      mapped = true
    }
    for (const { key } of DAY_FIELDS) {
      if (fields[`days.${key}`]) {
        dayInvalid[key] = true
        dayErrors[key] = 'Enter 0 to 10000 kcal, with at most one decimal place.'
        mapped = true
      }
    }
    if (!mapped) error.value = 'Cannot access goal. Please try again.'
  } finally {
    busy.value = false
  }
}

async function disable(): Promise<void> {
  if (busy.value) return
  clearFieldErrors()
  busy.value = true
  try {
    await request('DELETE', '/api/calorie-goal', undefined, controller.signal)
    notifyLocalWrite()
    configured.value = false
    show('Plan disabled.')
    await router.push('/')
  } catch {
    error.value = 'Cannot access goal. Please try again.'
  } finally {
    busy.value = false
  }
}

onMounted(() => void load())
</script>

<template>
  <main class="page">
    <div class="page-header">
      <RouterLink to="/" class="btn btn-small">{{ t('Back to log') }}</RouterLink>
      <h1>{{ t('Calorie plan') }}</h1>
    </div>

    <p v-if="loading" class="muted" role="status">{{ t('Loading…') }}</p>
    <p v-if="error" class="error-text" role="alert">{{ t(error) }}</p>
    <button v-if="!loaded && !loading" type="button" class="btn btn-small" @click="load">{{ t('Retry') }}</button>

    <form v-if="loaded" class="plan-form" data-test="goal-form" @submit.prevent="save">
      <div class="field">
        <label :for="startId">{{ t('Start date (Monday)') }}</label>
        <input
          :id="startId"
          v-model="startDate"
          name="startDate"
          class="input"
          :class="{ invalid: startInvalid }"
          type="date"
          required
          min="0001-01-01"
          step="7"
          :disabled="busy"
          :aria-invalid="startInvalid ? 'true' : 'false'"
          :aria-describedby="startError ? startErrorId : undefined"
          @input="syncStartInvalid($event.target as HTMLInputElement, 'input')"
          @change="syncStartInvalid($event.target as HTMLInputElement, 'change')"
          @blur="syncStartInvalid($event.target as HTMLInputElement, 'blur')"
          @invalid="syncStartInvalid($event.target as HTMLInputElement, 'invalid')"
        />
        <span v-if="startError" :id="startErrorId" class="field-error">{{ t(startError) }}</span>
      </div>

      <section class="fill-box">
        <label :for="fillId" class="label">{{ t('Quick fill all days (kcal)') }}</label>
        <div class="fill-row">
          <input
            :id="fillId"
            v-model="fillValue"
            name="fillDailyKcal"
            class="input"
            type="number"
            inputmode="decimal"
            min="0"
            max="10000"
            step="0.1"
            :disabled="busy"
          />
          <button type="button" class="btn" data-test="fill-equally" :disabled="busy" @click="fillEqually">
            {{ t('Fill equally') }}
          </button>
        </div>
      </section>

      <fieldset class="days-fieldset">
        <legend class="days-legend">{{ t('Daily targets (kcal)') }}</legend>
        <div class="days-grid">
          <div v-for="{ key, label } in DAY_FIELDS" :key="key" class="field">
            <label :for="dayIds[key].input">{{ t(label) }}</label>
            <input
              :id="dayIds[key].input"
              v-model="days[key]"
              :name="`days.${key}`"
              class="input"
              :class="{ invalid: dayInvalid[key] }"
              type="number"
              inputmode="decimal"
              required
              min="0"
              max="10000"
              step="0.1"
              :disabled="busy"
              :aria-invalid="dayInvalid[key] ? 'true' : 'false'"
              :aria-describedby="dayErrors[key] ? dayIds[key].error : undefined"
              @input="syncDayInvalid(key, $event.target as HTMLInputElement, 'input')"
              @blur="syncDayInvalid(key, $event.target as HTMLInputElement, 'blur')"
              @invalid="syncDayInvalid(key, $event.target as HTMLInputElement, 'invalid')"
            />
            <span v-if="dayErrors[key]" :id="dayIds[key].error" class="field-error">{{ t(dayErrors[key]) }}</span>
          </div>
        </div>
      </fieldset>

      <p class="weekly-total" data-test="weekly-total">
        {{ t('Weekly total: {amount} kcal', { amount: formatAmount(weeklyTotal) }) }}
      </p>
      <p v-if="daysError" class="error-text" role="alert">{{ t(daysError) }}</p>

      <div class="row">
        <button type="submit" class="btn btn-primary" :disabled="busy">{{ t('Save') }}</button>
        <button
          v-if="configured"
          type="button"
          class="btn btn-danger"
          data-test="disable-goal"
          :disabled="busy"
          @click="disable"
        >
          {{ t('Disable plan') }}
        </button>
      </div>
    </form>
  </main>
</template>

<style scoped>
.fill-box {
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius);
  background: var(--color-surface);
  margin-bottom: var(--space-3);
}

.fill-box .label {
  display: block;
  font-size: var(--font-small);
  color: var(--color-muted);
  margin-bottom: var(--space-1);
}

.fill-row {
  display: flex;
  gap: var(--space-2);
  align-items: center;
}

.fill-row .input {
  flex: 1;
}

.days-fieldset {
  border: none;
  padding: 0;
  margin: 0 0 var(--space-2);
}

.days-legend {
  font-size: var(--font-small);
  font-weight: 600;
  color: var(--color-muted);
  margin-bottom: var(--space-2);
  padding: 0;
}

.days-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
  gap: 0 var(--space-3);
}

.plan-form .input:user-invalid {
  border-color: var(--color-danger);
}

.weekly-total {
  margin: var(--space-2) 0 var(--space-3);
  font-weight: 600;
}
</style>
