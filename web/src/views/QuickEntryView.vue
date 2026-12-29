<script setup lang="ts">
import { t } from '@/locale'
import { computed, nextTick, onMounted, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import RejectedNotice from '@/components/RejectedNotice.vue'
import RetiredNotice from '@/components/RetiredNotice.vue'
import SaveStatus from '@/components/SaveStatus.vue'
import { ApiError, estimateQuickMeal } from '@/api/client'
import { appSync } from '@/data/appSync'
import { entryKey, localAccountId } from '@/data/db'
import { deleteEntry, getDay, updateEntry } from '@/data/repo'
import { formErrorsOf, rejectionOf } from '@/data/syncStatus'
import type { EntryView, QuickMealEstimate } from '@/api/types'
import { useRetireOnLeave } from '@/composables/useRetireOnLeave'
import { useSave } from '@/composables/useSave'
import { useToasts } from '@/composables/useToasts'
import { useUnsavedChanges } from '@/composables/useUnsavedChanges'
import { dateLabel, isValidDate, todayLocal } from '@/lib/date'
import { goBack } from '@/lib/navigation'
import { formatInputNumber } from '@/lib/nutrition'
import { buildQuick, emptyQuickDraft, quickDraftFrom, QUICK_MAX_NOTE, type QuickDraft } from '@/lib/quickEntry'

const route = useRoute()
const router = useRouter()
const { show } = useToasts()

/** Set when an existing quick entry is edited; a new one is created otherwise. */
const entryId = typeof route.params.id === 'string' && route.params.id !== '' ? route.params.id : null
const editing = entryId !== null

const entry = shallowRef<EntryView | null>(null)
const loadError = ref<string | null>(null)
const draft = ref<QuickDraft>(emptyQuickDraft())
const initial = ref<QuickDraft>(emptyQuickDraft())
const date = ref(typeof route.query.date === 'string' && isValidDate(route.query.date) ? route.query.date : todayLocal())
const clientErrors = ref<Record<string, string[]>>({})
const deleting = ref(false)
const kcalInput = ref<HTMLInputElement | null>(null)

const saver = useSave()
const { retired } = useRetireOnLeave(() => saver)
/** True while the form must not save or change: a save runs, or this screen was left. */
const busy = computed(() => retired.value || saver.state.value === 'saving')
const ready = computed(() => !editing || entry.value !== null)
/** A change of this entry that the server did not accept: saving the entry again replaces it. */
const rejection = computed(() => (entryId !== null ? rejectionOf(appSync.state, entryKey(entryId)) : null))
const discardingRejected = ref(false)

const estimateRequest = shallowRef<AbortController | null>(null)
const estimate = shallowRef<{ description: string; meal: QuickMealEstimate } | null>(null)
const estimateError = ref('')
const clarification = ref('')
const description = computed(() => draft.value.note.trim())
const estimateBlocked = computed(() => busy.value || !ready.value || deleting.value || discardingRejected.value)
const estimateLabel = computed(() => estimateRequest.value ? t('Cancel estimate') : t('Estimate meal calories and macros'))
const portions = computed(() => estimate.value?.meal.items.map(item =>
  t('{name} — {grams} g', { name: item.name, grams: formatInputNumber(item.grams) })).join(', '))

function cancelEstimate(): void {
  estimateRequest.value?.abort()
  estimateRequest.value = null
}

// An edit, even one the user later undoes, invalidates a pending answer. Retiring
// the screen also cancels it, before the next view finishes loading.
watch([draft, estimateBlocked], cancelEstimate, { deep: true, flush: 'sync' })
watch(description, () => {
  estimateError.value = ''
  clarification.value = ''
  if (description.value.length <= QUICK_MAX_NOTE) delete clientErrors.value.note
})

async function calculate(): Promise<void> {
  if (estimateRequest.value) {
    cancelEstimate()
    return
  }
  if (estimateBlocked.value || !description.value) return
  estimateError.value = ''
  clarification.value = ''
  if (description.value.length > QUICK_MAX_NOTE) {
    clientErrors.value.note = [`At most ${QUICK_MAX_NOTE} characters.`]
    return
  }
  delete clientErrors.value.note
  const controller = new AbortController()
  estimateRequest.value = controller
  try {
    const result = await estimateQuickMeal(description.value, controller.signal)
    if (controller.signal.aborted) return
    const { kcal, protein, fat, carbs } = result.totals
    if (![kcal, protein, fat, carbs].every(Number.isFinite) || !Array.isArray(result.items) || !result.items.length
        || !result.items.every(item => typeof item.name === 'string' && item.name.trim() && Number.isFinite(item.grams) && item.grams > 0)
        || typeof result.assumptions !== 'string') {
      estimateError.value = 'The meal estimate was incomplete or invalid.'
      return
    }
    const next = {
      note: draft.value.note, kcal: formatInputNumber(kcal), protein: formatInputNumber(protein),
      fat: formatInputNumber(fat), carbs: formatInputNumber(carbs),
    }
    if (Object.keys(buildQuick(next).errors).length) {
      estimateError.value = 'The meal estimate was incomplete or invalid.'
      return
    }
    estimateRequest.value = null
    draft.value = next
    estimate.value = { description: description.value, meal: result }
    clientErrors.value = {}
  } catch (e) {
    if (controller.signal.aborted) return
    if (e instanceof ApiError && e.category === 'unreadable') {
      estimateError.value = 'Please clarify the meal description.'
      clarification.value = e.reason ?? ''
    } else if (e instanceof ApiError && e.category === 'zero_calories') {
      estimateError.value = 'Estimate: 0 kcal. Quick entries require more than 0 kcal.'
    } else if (e instanceof ApiError && e.category === 'recognition_disabled') {
      estimateError.value = 'Meal estimation is not configured.'
    } else if (e instanceof ApiError && e.status === 429) {
      estimateError.value = 'The calculator is busy. Try again later.'
    } else if (e instanceof ApiError && e.kind === 'unreachable') {
      estimateError.value = 'Meal estimation needs a connection.'
    } else {
      estimateError.value = 'Could not estimate the meal. Try again or enter the values manually.'
    }
  } finally {
    if (estimateRequest.value === controller) estimateRequest.value = null
  }
}

const dirty = computed(() => !retired.value && ready.value && (
  JSON.stringify(draft.value) !== JSON.stringify(initial.value)
  || (entry.value !== null && date.value !== entry.value.date)
  || saver.state.value === 'uncertain' || saver.state.value === 'failed'))
useUnsavedChanges(dirty)

/** Errors arrive keyed `quick.kcal`; the form uses the bare field name. */
const errors = computed(() => {
  const result: Record<string, string[]> = {}
  const all = { ...formErrorsOf(rejection.value), ...saver.error.value?.fieldErrors }
  for (const [key, messages] of Object.entries(all)) {
    result[key.startsWith('quick.') ? key.slice('quick.'.length) : key] = messages
  }
  return { ...result, ...clientErrors.value }
})

function fieldErrors(key: string): string[] {
  return errors.value[key] ?? []
}

function readHistoryEntry(): EntryView | null {
  const state = window.history.state as { entry?: string; calcalcUserId?: string } | null
  const owner = localAccountId()
  if (!owner || state?.calcalcUserId !== owner || typeof state.entry !== 'string') {
    return null
  }
  try {
    const parsed = JSON.parse(state.entry) as EntryView
    return parsed.id === entryId && parsed.kind === 'Quick' ? parsed : null
  } catch {
    return null
  }
}

async function load(): Promise<void> {
  if (retired.value || !editing) {
    return
  }
  loadError.value = null
  try {
    let found = readHistoryEntry()
    if (!found) {
      // Opened directly (for example after a page refresh): find it in its day.
      const day = typeof route.query.date === 'string' && isValidDate(route.query.date) ? route.query.date : null
      if (day) {
        found = (await getDay(day)).entries.find((e) => e.id === entryId) ?? null
      }
    }
    if (retired.value) {
      return
    }
    if (!found || found.kind !== 'Quick') {
      loadError.value = 'This entry was not found.'
      return
    }
    entry.value = found
    date.value = found.date
    draft.value = quickDraftFrom(found)
    initial.value = quickDraftFrom(found)
    void nextTick(() => kcalInput.value?.focus())
  } catch (e) {
    loadError.value = e instanceof ApiError ? (e.kind === 'unreachable' ? 'Server unreachable.' : e.message) : String(e)
  }
}

async function save(): Promise<void> {
  // Nothing is sent while a save runs or after the screen was left.
  if (busy.value || !ready.value || estimateRequest.value) {
    return
  }
  if (!isValidDate(date.value)) {
    clientErrors.value = { date: ['Pick a date.'] }
    return
  }
  const built = buildQuick(draft.value)
  clientErrors.value = built.errors
  if (Object.keys(built.errors).length > 0) {
    return
  }
  let saved: EntryView | null
  if (editing) {
    const body = { date: date.value, grams: null, portionFraction: null, quick: built.input }
    saved = await saver.run((signal) => updateEntry(entryId, body, signal))
  } else {
    saved = await saver.saveEntry({ date: date.value, foodId: null, newFood: null, grams: null, portionFraction: null, quick: built.input })
  }
  // A leave accepted while this answer was on its way has retired the screen: it says and does nothing.
  if (!saved || retired.value) {
    return
  }
  initial.value = { ...draft.value }
  show(editing ? 'Entry saved' : 'Saved')
  if (editing) {
    goBack(router)
  } else {
    void router.push(date.value === todayLocal() ? { name: 'today' } : { name: 'day', params: { date: date.value } })
  }
}

async function remove(): Promise<void> {
  const current = entry.value
  if (!current || retired.value) {
    return
  }
  deleting.value = true
  try {
    await deleteEntry(current.id)
    if (retired.value) {
      return
    }
    initial.value = { ...draft.value }
    date.value = current.date
    show(`Deleted ${current.foodName}`)
    goBack(router)
  } catch (e) {
    if (!retired.value) {
      show(e instanceof ApiError ? () => t('Not deleted: {error}', { error: t(e.message) }) : 'Not deleted')
    }
  } finally {
    deleting.value = false
  }
}

/** Drops the change the server did not accept; the entry goes back to the server's version. */
async function discardRejected(): Promise<void> {
  const change = rejection.value
  if (!change || retired.value || discardingRejected.value) {
    return
  }
  discardingRejected.value = true
  try {
    await appSync.discardRejected(change.opId)
    if (retired.value) {
      return
    }
    // The form shows the dropped change; leaving it is not losing input.
    initial.value = { ...draft.value }
    if (entry.value) {
      date.value = entry.value.date
    }
    show('Change discarded')
    goBack(router)
  } finally {
    discardingRejected.value = false
  }
}

onMounted(() => {
  if (editing) {
    void load()
  } else {
    void nextTick(() => kcalInput.value?.focus())
  }
})
</script>

<template>
  <main class="page">
    <header class="page-header">
      <button type="button" class="btn btn-icon" :aria-label="t('Back')" @click="goBack(router)">←</button>
      <h1>{{ t(editing ? 'Edit quick entry' : 'Quick entry') }}<template v-if="!editing"> · {{ dateLabel(date) }}</template></h1>
    </header>

    <RetiredNotice v-if="retired" />

    <p v-if="loadError" class="error-text">
      {{ t(loadError) }}
      <button type="button" class="btn btn-small" :disabled="retired" @click="load">{{ t('Retry') }}</button>
    </p>
    <p v-else-if="!ready" class="muted">{{ t('Loading…') }}</p>

    <RejectedNotice v-if="ready && rejection" :change="rejection" :busy="busy || discardingRejected" @discard="discardRejected" />
    <form v-if="ready" class="quick-form" novalidate @submit.prevent="save">
      <div class="field">
        <label for="quick-kcal">{{ t('Kcal') }}</label>
        <input
          id="quick-kcal"
          ref="kcalInput"
          v-model="draft.kcal"
          class="input"
          :class="{ invalid: fieldErrors('kcal').length > 0 }"
          type="text"
          inputmode="decimal"
          autocomplete="off"
          :disabled="busy"
          data-test="quick-kcal"
        />
        <span v-for="m in fieldErrors('kcal')" :key="m" class="field-error">{{ t(m) }}</span>
      </div>

      <div class="macros">
        <div class="field">
          <label for="quick-protein">{{ t('Protein, g') }}</label>
          <input id="quick-protein" v-model="draft.protein" class="input" :class="{ invalid: fieldErrors('protein').length > 0 }" type="text" inputmode="decimal" autocomplete="off" :disabled="busy" data-test="quick-protein" />
          <span v-for="m in fieldErrors('protein')" :key="m" class="field-error">{{ t(m) }}</span>
        </div>
        <div class="field">
          <label for="quick-fat">{{ t('Fat, g') }}</label>
          <input id="quick-fat" v-model="draft.fat" class="input" :class="{ invalid: fieldErrors('fat').length > 0 }" type="text" inputmode="decimal" autocomplete="off" :disabled="busy" data-test="quick-fat" />
          <span v-for="m in fieldErrors('fat')" :key="m" class="field-error">{{ t(m) }}</span>
        </div>
        <div class="field">
          <label for="quick-carbs">{{ t('Carbs, g') }}</label>
          <input id="quick-carbs" v-model="draft.carbs" class="input" :class="{ invalid: fieldErrors('carbs').length > 0 }" type="text" inputmode="decimal" autocomplete="off" :disabled="busy" data-test="quick-carbs" />
          <span v-for="m in fieldErrors('carbs')" :key="m" class="field-error">{{ t(m) }}</span>
        </div>
      </div>

      <div class="field">
        <label for="quick-note">{{ t('Meal description (optional)') }}</label>
        <div class="description-row">
          <input
            id="quick-note"
            v-model="draft.note"
            class="input"
            :class="{ invalid: fieldErrors('note').length > 0 }"
            type="text"
            :maxlength="QUICK_MAX_NOTE + 50"
            :placeholder="t('2 eggs and an apple')"
            autocomplete="off"
            :disabled="busy"
            data-test="quick-note"
          />
          <button
            type="button" class="btn calculator" data-test="quick-estimate"
            :disabled="estimateBlocked || !description" :aria-label="estimateLabel" :title="estimateLabel"
            aria-describedby="estimate-status" @click="calculate"
          >
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
              <path v-if="estimateRequest" d="M6 6l12 12M18 6 6 18" />
              <g v-else>
                <rect x="4" y="2" width="16" height="20" rx="3" />
                <rect x="7.5" y="5.5" width="9" height="3.5" rx="0.7" />
                <path d="M8 12.5h.2m3.7 0h.2m3.7 0h.2M8 15.5h.2m3.7 0h.2m3.8 0v3M8 18.5h.2m3.7 0h.2" />
              </g>
            </svg>
          </button>
        </div>
        <span v-for="m in fieldErrors('note')" :key="m" class="field-error">{{ t(m) }}</span>
        <div id="estimate-status" class="estimate-status muted" role="status" aria-atomic="true">
          <div v-if="estimate && estimate.description !== description">{{ t('The estimate is for the previous description. Recalculate or check the values.') }}</div>
          <span v-if="estimateRequest">{{ t('Estimating the meal… Tap × to cancel.') }}</span>
          <span v-else-if="estimateError" class="field-error">{{ t(estimateError) }} {{ clarification }}</span>
          <span v-else-if="!estimate">{{ t('The calculator sends only the description to OpenAI.') }}</span>
          <div v-if="estimate && estimate.description === description && !estimateRequest">
            <strong>{{ estimateError ? t('Last successful estimate') : t('AI estimate') }}:</strong>
            {{ portions }}. {{ estimate.meal.assumptions }}
          </div>
        </div>
      </div>

      <div v-if="editing" class="field">
        <label for="quick-date">{{ t('Date') }}</label>
        <input id="quick-date" v-model="date" class="input" type="date" :disabled="busy" data-test="quick-date" />
        <span v-for="m in fieldErrors('date')" :key="m" class="field-error">{{ t(m) }}</span>
      </div>

      <SaveStatus :state="saver.state.value" :error="saver.error.value" @retry="save" />

      <button type="submit" class="btn btn-primary save" :disabled="busy || !!estimateRequest" data-test="quick-save">{{ t('Save') }}</button>

      <div v-if="editing" class="row actions">
        <button type="button" class="btn btn-danger" :disabled="deleting || busy" data-test="quick-delete" @click="remove">{{ t('Delete entry') }}</button>
      </div>
    </form>
  </main>
</template>

<style scoped>
.quick-form {
  padding: var(--space-3) 0;
}

.macros {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: var(--space-3);
}

.description-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) var(--touch);
  gap: var(--space-2);
}

.calculator {
  padding: 0;
  color: var(--color-accent);
  background: var(--color-accent-soft);
}

.estimate-status {
  font-size: var(--font-small);
  overflow-wrap: anywhere;
}

.save {
  width: 100%;
}

.actions {
  justify-content: flex-end;
  margin-top: var(--space-3);
}
</style>
