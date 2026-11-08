<script setup lang="ts">
import { t } from '@/locale'
import { computed, onMounted, ref, shallowRef } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import AmountPanel, { type AmountValue, type AmountFood } from '@/components/AmountPanel.vue'
import RejectedNotice from '@/components/RejectedNotice.vue'
import RetiredNotice from '@/components/RetiredNotice.vue'
import SaveStatus from '@/components/SaveStatus.vue'
import { ApiError } from '@/api/client'
import { appSync } from '@/data/appSync'
import { entryKey, localAccountId } from '@/data/db'
import { deleteEntry, getDay, getFood, updateEntry } from '@/data/repo'
import { formErrorsOf, rejectionOf } from '@/data/syncStatus'
import type { EntryUpdate, EntryView, FoodView } from '@/api/types'
import { useRetireOnLeave } from '@/composables/useRetireOnLeave'
import { useSave } from '@/composables/useSave'
import { useToasts } from '@/composables/useToasts'
import { useUnsavedChanges } from '@/composables/useUnsavedChanges'
import { isValidDate } from '@/lib/date'
import { forEntry, formatAmount, parseNumber, scaleTotals } from '@/lib/nutrition'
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
/** A change of this entry that the server did not accept: saving the entry again replaces it. */
const rejection = computed(() => rejectionOf(appSync.state, entryKey(String(route.params.id))))
const rejectedErrors = computed(() => formErrorsOf(rejection.value))
const discardingRejected = ref(false)
const panelErrors = computed(() => {
  const server = saver.error.value?.fieldErrors ?? {}
  const all = { ...rejectedErrors.value, ...server }
  return amountError.value ? { ...all, grams: [amountError.value] } : all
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
  // The food decides the amount mode, so nothing shows until it has loaded.
  if (!entry.value || !food.value) {
    return null
  }
  const stored = entry.value
  // A portion-only entry (no grams) is a per-portion food whose weight is unknown: its preview
  // comes from the one-portion values stored with the entry.
  const portionOnly = stored.grams === null
  return {
    name: stored.foodName,
    manufacturerName: stored.manufacturerName,
    basis: portionUiFor(stored, food.value) ? 'PerPortion' : 'Per100g',
    kcal: stored.kcalPerPortion ?? 0,
    protein: stored.proteinPerPortion ?? 0,
    fat: stored.fatPerPortion ?? 0,
    carbs: stored.carbsPerPortion ?? 0,
    standardPortionGrams: portionOnly ? null : (food.value?.standardPortionGrams ?? null),
    portions: food.value?.portions ?? [],
  }
})

/**
 * The amount is entered in portions for a portion-only entry, and for an entry of a per-portion food
 * that still has a weight. An entry logged in grams whose food lost its weight stays in grams, so it
 * is edited from its own per-100 g snapshot.
 */
function portionUiFor(stored: EntryView, loaded: FoodView): boolean {
  return stored.grams === null || (loaded.basis === 'PerPortion' && (loaded.standardPortionGrams ?? 0) > 0)
}

const portionUi = computed(() => panelFood.value?.basis === 'PerPortion')

/** The amount shown first: the stored fraction, or for a weighted per-portion entry its grams as a fraction. */
function initialAmount(found: EntryView, loaded: FoodView | null): AmountValue {
  if (found.grams === null) {
    return { gramsText: '', fraction: found.portionFraction ?? 1 }
  }
  if (loaded && portionUiFor(found, loaded)) {
    const weight = loaded.standardPortionGrams
    // The stored grams are the amount; the fraction shown is those grams over the current weight, so an
    // untouched entry previews exactly what is stored even after the food's weight changed.
    const fraction = weight != null && weight > 0 ? Number((found.grams / weight).toFixed(6)) : (found.portionFraction ?? 1)
    return { gramsText: '', fraction }
  }
  return { gramsText: formatAmount(found.grams), fraction: null }
}

/** The live preview scales the stored totals by new grams / stored grams. */
const previewFor = computed(() => {
  const stored = entry.value
  // A portion-only entry has no grams: its preview is recomputed from the stored per-portion values.
  if (!stored || stored.grams === null) {
    return null
  }
  // Grams are recomputed from the entry's own per-100 g snapshot, as the server does (item 14 step 3).
  if (stored.kcalPer100g !== null && stored.proteinPer100g !== null && stored.fatPer100g !== null && stored.carbsPer100g !== null) {
    const snapshot = { kcal: stored.kcalPer100g, protein: stored.proteinPer100g, fat: stored.fatPer100g, carbs: stored.carbsPer100g }
    return (grams: number) => forEntry(snapshot, grams)
  }
  return (grams: number) => scaleTotals(stored, stored.grams ?? 0, grams)
})

function onAmount(value: AmountValue): void {
  amount.value = value
  amountChanged.value = true
  amountError.value = null
}

function readHistoryEntry(): EntryView | null {
  const state = window.history.state as { entry?: string; calcalcUserId?: string } | null
  const owner = localAccountId()
  if (!owner || state?.calcalcUserId !== owner || typeof state.entry !== 'string') {
    return null
  }
  try {
    const parsed = JSON.parse(state.entry) as EntryView
    if (parsed.id !== route.params.id) {
      return null
    }
    // An entry cached by an older app version lacks the snapshot fields: fetch it again.
    const snapshot: unknown[] = [
      parsed.kcalPer100g, parsed.proteinPer100g, parsed.fatPer100g, parsed.carbsPer100g,
      parsed.kcalPerPortion, parsed.proteinPerPortion, parsed.fatPerPortion, parsed.carbsPerPortion,
    ]
    return snapshot.every((value) => value === null || typeof value === 'number') ? parsed : null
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
  const owner = localAccountId()
  try {
    let found = readHistoryEntry()
    if (!found) {
      // Opened directly (for example after a page refresh): find it in its day.
      const day = typeof route.query.date === 'string' && isValidDate(route.query.date) ? route.query.date : null
      if (day) {
        found = (await getDay(day)).entries.find((e) => e.id === route.params.id) ?? null
      }
    }
    if (retired.value || !owner || owner !== localAccountId()) {
      return
    }
    if (!found) {
      loadError.value = 'This entry was not found.'
      return
    }
    entry.value = found
    if (found.foodId === null) {
      // A quick entry has no food; it is edited on its own form.
      void router.replace({ name: 'quick', params: { id: found.id }, query: { date: found.date }, state: { calcalcUserId: owner, entry: JSON.stringify(found) } })
      return
    }
    date.value = found.date
    amount.value = initialAmount(found, null)
    amountChanged.value = false
    food.value = await getFood(found.foodId)
    // The food's basis decides whether the amount is grams or portions.
    if (!amountChanged.value) {
      amount.value = initialAmount(found, food.value)
    }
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
    } else if (portionUi.value) {
      // A per-portion entry takes a fraction only; a typed grams amount is not valid for it.
      amountError.value = 'Enter an amount in portions.'
      return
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
    amountChanged.value = false
    if (entry.value) {
      date.value = entry.value.date
    }
    show('Change discarded')
    goBack(router)
  } finally {
    discardingRejected.value = false
  }
}

onMounted(load)
</script>

<template>
  <main class="page">
    <header class="page-header">
      <button type="button" class="btn btn-icon" :aria-label="t('Back')" @click="goBack(router)">←</button>
      <h1>{{ t('Edit entry') }}</h1>
    </header>

    <RetiredNotice v-if="retired" />

    <p v-if="loadError" class="error-text">
      {{ t(loadError) }}
      <button type="button" class="btn btn-small" :disabled="retired" @click="load">{{ t('Retry') }}</button>
    </p>
    <p v-else-if="!entry || !panelFood" class="muted">{{ t('Loading…') }}</p>

    <template v-if="entry && panelFood">
      <RejectedNotice v-if="rejection" :change="rejection" :busy="busy || discardingRejected" @discard="discardRejected" />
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
          <label for="entry-date">{{ t('Date') }}</label>
          <input id="entry-date" v-model="date" class="input" type="date" :disabled="busy" data-test="entry-date" />
          <span v-if="dateError" class="field-error">{{ t(dateError) }}</span>
          <span v-for="m in saver.error.value?.fieldErrors.date ?? rejectedErrors.date ?? []" :key="m" class="field-error">{{ t(m) }}</span>
        </div>
        <SaveStatus :state="saver.state.value" :error="saver.error.value" @retry="save" />
      </AmountPanel>

      <div class="row actions">
        <RouterLink v-if="entry.foodId !== null" class="btn" :to="{ name: 'food', params: { id: entry.foodId } }">{{ t('Edit food') }}</RouterLink>
        <button type="button" class="btn btn-danger" :disabled="deleting || busy" data-test="entry-delete" @click="remove">{{ t('Delete entry') }}</button>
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
