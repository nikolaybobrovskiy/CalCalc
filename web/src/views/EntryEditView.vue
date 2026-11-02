<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import AmountPanel, { type AmountValue, type AmountFood } from '@/components/AmountPanel.vue'
import RetiredNotice from '@/components/RetiredNotice.vue'
import SaveStatus from '@/components/SaveStatus.vue'
import { ApiError, deleteEntry, getDay, getFood, updateEntry } from '@/api/client'
import type { EntryUpdate, EntryView, FoodView } from '@/api/types'
import { useRetireOnLeave } from '@/composables/useRetireOnLeave'
import { useSave } from '@/composables/useSave'
import { useToasts } from '@/composables/useToasts'
import { useUnsavedChanges } from '@/composables/useUnsavedChanges'
import { isValidDate } from '@/lib/date'
import { formatAmount, parseNumber, scaleTotals } from '@/lib/nutrition'
import { goBack } from '@/lib/navigation'

const route = useRoute()
const router = useRouter()
const { show } = useToasts()

const entry = shallowRef<EntryView | null>(null)
const food = shallowRef<FoodView | null>(null)
const loadError = ref<string | null>(null)
const date = ref('')
const amount = ref<AmountValue>({ gramsText: '', fraction: null })
/** An amount is sent only if the user changed it. */
const amountChanged = ref(false)
const deleting = ref(false)
/** Shown when the date field is empty or not a real date. */
const dateError = ref<string | null>(null)
/** Shown when Retry is pressed with an empty or invalid amount. */
const amountError = ref<string | null>(null)
const panelErrors = computed(() => {
  const server = saver.error.value?.fieldErrors ?? {}
  return amountError.value ? { ...server, grams: [amountError.value] } : server
})

const saver = useSave()

// Once a leave of this screen is accepted, the screen is finished (see useRetireOnLeave): an update
// or delete that answers later must not toast or navigate, and nothing is sent from it again.
const { retired } = useRetireOnLeave(() => saver)
/** True while the form must not save or change: a save runs, or this screen was left. */
const busy = computed(() => retired.value || saver.state.value === 'saving')

const dirty = computed(() => !retired.value && entry.value !== null && (amountChanged.value || date.value !== entry.value.date))
useUnsavedChanges(dirty)

/**
 * What the amount panel works with: the entry's name, and the food's *current* standard
 * portion and named portions. Fraction buttons show only if the food has a standard
 * portion now; a new fraction converts with that current weight.
 */
const panelFood = computed<AmountFood | null>(() => {
  if (!entry.value) {
    return null
  }
  return {
    name: entry.value.foodName,
    manufacturerName: entry.value.manufacturerName,
    basis: 'Per100g',
    kcal: 0,
    protein: 0,
    fat: 0,
    carbs: 0,
    standardPortionGrams: food.value?.standardPortionGrams ?? null,
    portions: food.value?.portions ?? [],
  }
})

/** The live preview scales the stored totals by new grams / stored grams. */
const previewFor = computed(() => {
  const stored = entry.value
  return stored ? (grams: number) => scaleTotals(stored, stored.grams, grams) : null
})

function onAmount(value: AmountValue): void {
  amount.value = value
  amountChanged.value = true
  amountError.value = null
}

function readHistoryEntry(): EntryView | null {
  const state = window.history.state as { entry?: string } | null
  if (typeof state?.entry !== 'string') {
    return null
  }
  try {
    const parsed = JSON.parse(state.entry) as EntryView
    return parsed.id === route.params.id ? parsed : null
  } catch {
    return null
  }
}

async function load(): Promise<void> {
  // A screen that was left loads nothing more.
  if (retired.value) {
    return
  }
  loadError.value = null
  try {
    let found = readHistoryEntry()
    if (!found) {
      // Opened directly (for example after a page refresh): find it in its day.
      const day = typeof route.query.date === 'string' && isValidDate(route.query.date) ? route.query.date : null
      if (day) {
        found = (await getDay(day)).entries.find((e) => e.id === route.params.id) ?? null
      }
    }
    if (retired.value) {
      return
    }
    if (!found) {
      loadError.value = 'This entry was not found.'
      return
    }
    entry.value = found
    date.value = found.date
    amount.value = { gramsText: formatAmount(found.grams), fraction: null }
    amountChanged.value = false
    food.value = await getFood(found.foodId)
  } catch (e) {
    loadError.value = e instanceof ApiError ? (e.kind === 'unreachable' ? 'Server unreachable.' : e.message) : String(e)
  }
}

async function save(): Promise<void> {
  const current = entry.value
  // Nothing is sent while a save runs or after the screen was left.
  if (!current || busy.value) {
    return
  }
  dateError.value = isValidDate(date.value) ? null : 'Pick a date.'
  if (dateError.value) {
    return
  }
  const body: EntryUpdate = { date: date.value, grams: null, portionFraction: null }
  if (amountChanged.value) {
    if (amount.value.fraction != null) {
      body.portionFraction = amount.value.fraction
    } else {
      const grams = parseNumber(amount.value.gramsText)
      // The same check as the disabled Save button: Retry must not turn a bad amount into "unchanged".
      if (grams == null || !Number.isFinite(grams) || grams <= 0) {
        amountError.value = 'Enter a number of grams.'
        return
      }
      amountError.value = null
      body.grams = grams
    }
  }
  const updated = await saver.run((signal) => updateEntry(current.id, body, signal))
  // A leave accepted while this answer was on its way has retired the screen: it says and does nothing.
  if (updated && !retired.value) {
    entry.value = updated
    amountChanged.value = false
    show('Entry saved')
    goBack(router)
  }
}

async function remove(): Promise<void> {
  const current = entry.value
  // Nothing is sent after the screen was left.
  if (!current || retired.value) {
    return
  }
  deleting.value = true
  try {
    await deleteEntry(current.id)
    if (retired.value) {
      return
    }
    amountChanged.value = false
    date.value = current.date
    show(`Deleted ${current.foodName}`)
    goBack(router)
  } catch (e) {
    if (!retired.value) {
      show(e instanceof ApiError ? `Not deleted: ${e.message}` : 'Not deleted')
    }
  } finally {
    deleting.value = false
  }
}

onMounted(load)
</script>

<template>
  <main class="page">
    <header class="page-header">
      <button type="button" class="btn btn-icon" aria-label="Back" @click="goBack(router)">←</button>
      <h1>Edit entry</h1>
    </header>

    <RetiredNotice v-if="retired" />

    <p v-if="loadError" class="error-text">
      {{ loadError }}
      <button type="button" class="btn btn-small" :disabled="retired" @click="load">Retry</button>
    </p>
    <p v-else-if="!entry || !panelFood" class="muted">Loading…</p>

    <template v-if="entry && panelFood">
      <AmountPanel
        :model-value="amount"
        :food="panelFood"
        :preview-for="previewFor"
        :busy="busy"
        :errors="panelErrors"
        :autofocus="false"
        @update:model-value="onAmount"
        @save="save"
      >
        <div class="field">
          <label for="entry-date">Date</label>
          <input id="entry-date" v-model="date" class="input" type="date" :disabled="busy" data-test="entry-date" />
          <span v-if="dateError" class="field-error">{{ dateError }}</span>
          <span v-for="m in saver.error.value?.fieldErrors.date ?? []" :key="m" class="field-error">{{ m }}</span>
        </div>
        <SaveStatus :state="saver.state.value" :error="saver.error.value" @retry="save" />
      </AmountPanel>

      <div class="row actions">
        <RouterLink class="btn" :to="{ name: 'food', params: { id: entry.foodId } }">Edit food</RouterLink>
        <button type="button" class="btn btn-danger" :disabled="deleting || busy" data-test="entry-delete" @click="remove">Delete entry</button>
      </div>
    </template>
  </main>
</template>

<style scoped>
.actions {
  justify-content: space-between;
  margin-top: var(--space-3);
}
</style>
