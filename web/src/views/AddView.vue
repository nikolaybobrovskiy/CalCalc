<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router'
import SearchBox from '@/components/SearchBox.vue'
import FoodResultList from '@/components/FoodResultList.vue'
import AmountPanel, { type AmountValue } from '@/components/AmountPanel.vue'
import FoodForm from '@/components/FoodForm.vue'
import SaveStatus from '@/components/SaveStatus.vue'
import { ApiError, setFavorite } from '@/api/client'
import type { FoodInput, FoodSearchItem } from '@/api/types'
import { useFoodSearch } from '@/composables/useFoodSearch'
import { useSave } from '@/composables/useSave'
import { useToasts } from '@/composables/useToasts'
import { useUnsavedChanges } from '@/composables/useUnsavedChanges'
import { isValidDate, todayLocal, dateLabel } from '@/lib/date'
import { draftToInput, emptyDraft, errorsUnder, type FoodDraft } from '@/lib/foodDraft'
import { leaveWarning } from '@/lib/leaveWarning'
import { parseNumber } from '@/lib/nutrition'

const route = useRoute()
const router = useRouter()
const { show } = useToasts()

const date = computed(() => {
  const q = route.query.date
  return typeof q === 'string' && isValidDate(q) ? q : todayLocal()
})

const { query, results, resultsQuery, loading, error: searchError, refresh } = useFoodSearch()
const searchBox = ref<InstanceType<typeof SearchBox> | null>(null)

type Mode = 'search' | 'amount' | 'create'
const mode = ref<Mode>('search')
const selected = shallowRef<FoodSearchItem | null>(null)
const amount = ref<AmountValue>({ gramsText: '', fraction: null })
const draft = ref<FoodDraft>(emptyDraft())
const clientErrors = ref<Record<string, string[]>>({})
/** Shown when Save or Retry is pressed with an empty or invalid amount. */
const amountError = ref<string | null>(null)

// The message belongs to the amount it was reported for, so a new amount clears it.
watch(amount, () => {
  amountError.value = null
})

// One save (one entry id) per form: picking a food or opening the create form starts a new one.
const saver = shallowRef(useSave())
/**
 * True once this screen has accepted a leave and the next screen is still loading. The form stays
 * up until that screen arrives, but its save path is stopped: Save, Retry and the amount do nothing
 * while the user is on the way out.
 */
const leaving = ref(false)
/** The path of the leave this screen accepted, so only that navigation can give the form back. */
let leaveTarget: string | null = null
const busy = computed(() => leaving.value || saver.value.state.value === 'saving')

/**
 * Ends the current form: its running request is stopped and a later answer is ignored, so
 * nothing from it can toast, navigate or change the form that replaces it.
 */
function startForm(): void {
  saver.value.discard()
  saver.value = useSave()
}

/** The new-food form is blocked by its manufacturer picker (creating, or unresolved text). */
const formBlocked = ref(false)
/**
 * The new food exactly as the first attempt sent it. While its outcome is unknown the food
 * may already exist with these values, and a later save cannot change it, so retries send
 * this copy and the food fields stay locked (`foodLocked`). Only the amount can change; the
 * 200-then-PUT path in useSave brings the saved entry in line with it.
 */
const sentFood = shallowRef<FoodInput | null>(null)
/** The food fields are locked while a save runs and after one ended without an answer. */
const foodLocked = computed(() => busy.value || sentFood.value !== null)
watch(() => saver.value.state.value, (state) => {
  // A 400 on the create request is a definitive answer: the server checks for an existing
  // entry id first, and a rejected request writes nothing, so the food can be corrected
  // again. A 400 on the follow-up PUT is different: the food and entry already exist.
  if (state === 'failed' && saver.value.error.value?.kind === 'validation' && !saver.value.entryExists.value) {
    sentFood.value = null
  }
})

/** Text shown above locked food fields; null while a save is running. */
const lockNotice = computed(() => {
  if (busy.value || sentFood.value === null) {
    return null
  }
  return saver.value.state.value === 'uncertain'
    ? 'Not sure the last save went through, so the food stays as it was sent. The amount can still change.'
    : 'The food was already sent and may be saved, so it stays as it was sent. The amount can still change.'
})

const dirty = computed(() =>
  (mode.value === 'amount' && amount.value.gramsText.trim() !== '')
  || mode.value === 'create'
  || saver.value.state.value === 'uncertain'
  || saver.value.state.value === 'failed')
useUnsavedChanges(dirty)

/** "Create '<text>'" shows when a finished search for the typed text found nothing. */
const createText = computed(() => {
  const text = query.value.trim()
  return text && !loading.value && resultsQuery.value === query.value && results.value.length === 0 ? text : null
})

const amountErrors = computed(() => {
  const server = saver.value.error.value?.fieldErrors ?? {}
  return amountError.value ? { ...server, grams: [amountError.value] } : server
})
const formErrors = computed(() => {
  const server = saver.value.error.value?.fieldErrors ?? {}
  return { ...errorsUnder(server, 'newFood.'), grams: server.grams ?? [], portionFraction: server.portionFraction ?? [], ...clientErrors.value }
})

function select(item: FoodSearchItem): void {
  startForm()
  selected.value = item
  amount.value = { gramsText: '', fraction: null }
  mode.value = 'amount'
}

function openCreate(text: string): void {
  startForm()
  draft.value = emptyDraft(text)
  clientErrors.value = {}
  sentFood.value = null
  mode.value = 'create'
}

function backToSearch(): void {
  // Leaving drops this form and its entry id; a later save of the same food would get a new id.
  const question = leaveWarning(saver.value.state.value)
  if (question !== null && !window.confirm(question)) {
    return
  }
  // The user chose to leave, so the attempt stops here instead of acting on the search screen.
  saver.value.discard()
  mode.value = 'search'
  selected.value = null
  void Promise.resolve().then(() => searchBox.value?.focus())
}

// The same question for browser or system Back, the "Edit food" link and any other way out.
onBeforeRouteLeave((to) => {
  const question = leaveWarning(saver.value.state.value)
  if (question !== null && !window.confirm(question)) {
    return false
  }
  // Confirmed: the form stops acting here, before the next screen loads, so a save that answers
  // while the next screen is still loading cannot toast, navigate or touch it. The request is only
  // suspended, so a leave that is cancelled leaves the form able to save again.
  leaving.value = true
  leaveTarget = to.fullPath
  saver.value.suspend()
  return true
})

// A leave that fails (a screen that cannot be loaded) leaves this screen in place: the form must
// still save. Only the leave this screen accepted counts, so another navigation's failure cannot
// start a save of a form that is on its way out.
function leaveFailed(): void {
  leaving.value = false
  leaveTarget = null
}
const stopAfterEach = router.afterEach((to, _from, failure) => {
  if (failure && leaveTarget !== null && to.fullPath === leaveTarget) {
    leaveFailed()
  }
})
const stopOnError = router.onError((_error, to) => {
  if (leaveTarget !== null && to.fullPath === leaveTarget) {
    leaveFailed()
  }
})

// The screen is gone: a save that ends later must not toast, navigate or touch anything.
onBeforeUnmount(() => {
  stopAfterEach()
  stopOnError()
  saver.value.discard()
})

async function toggleFavorite(item: FoodSearchItem): Promise<void> {
  try {
    await setFavorite(item.id, !item.isFavorite)
  } catch (e) {
    show(e instanceof ApiError ? e.message : 'Could not change the favourite.')
  }
  await refresh()
}

function finish(): void {
  show('Saved')
  void router.push(date.value === todayLocal() ? { name: 'today' } : { name: 'day', params: { date: date.value } })
}

async function saveAmount(): Promise<void> {
  const food = selected.value
  // busy also covers a leave the user has accepted: Save and Retry do nothing on the way out.
  if (!food || busy.value) {
    return
  }
  const fraction = amount.value.fraction
  const grams = fraction == null ? parseNumber(amount.value.gramsText) : null
  // The same checks as the disabled Save button, so Retry cannot send a bad amount.
  if (fraction == null && (grams == null || !Number.isFinite(grams) || grams <= 0)) {
    amountError.value = 'Enter a number of grams.'
    return
  }
  amountError.value = null
  const entry = await saver.value.saveEntry({
    date: date.value,
    foodId: food.id,
    newFood: null,
    grams,
    portionFraction: fraction,
  })
  if (entry) {
    finish()
  }
}

async function saveNewFood(): Promise<void> {
  // busy also covers a leave the user has accepted: Save and Retry do nothing on the way out.
  if (busy.value) {
    return
  }
  const errors: Record<string, string[]> = {}
  let food = sentFood.value
  if (food === null) {
    // The same gate as the form's Save button: Retry must not bypass a pending manufacturer.
    if (formBlocked.value) {
      return
    }
    const built = draftToInput(draft.value)
    Object.assign(errors, built.errors)
    food = built.input
  }
  const grams = parseNumber(draft.value.amountGrams)
  // The same checks as the server's amount rule; an empty amount would otherwise mean
  // "unchanged" in the follow-up PUT for an entry that already exists.
  if (grams == null || !Number.isFinite(grams) || grams <= 0) {
    errors.grams = ['Enter a number of grams.']
  }
  clientErrors.value = errors
  if (Object.keys(errors).length > 0) {
    return
  }
  // From the first attempt on, the food is fixed until a definitive rejection (see sentFood).
  sentFood.value = food
  const entry = await saver.value.saveEntry({
    date: date.value,
    foodId: null,
    newFood: food,
    grams,
    portionFraction: null,
  })
  if (entry) {
    finish()
  }
}

function retry(): void {
  if (mode.value === 'create') {
    void saveNewFood()
  } else {
    void saveAmount()
  }
}
</script>

<template>
  <main class="page">
    <header class="page-header">
      <button v-if="mode !== 'search'" type="button" class="btn btn-icon" aria-label="Back to search" @click="backToSearch">←</button>
      <RouterLink v-else class="btn btn-icon" aria-label="Back to the day" :to="date === todayLocal() ? { name: 'today' } : { name: 'day', params: { date } }">←</RouterLink>
      <h1>Add · {{ dateLabel(date) }}</h1>
    </header>

    <template v-if="mode === 'search'">
      <SearchBox ref="searchBox" v-model="query" autofocus />
      <p v-if="searchError" class="error-text">
        {{ searchError.kind === 'unreachable' ? 'Server unreachable.' : searchError.message }}
        <button type="button" class="btn btn-small" @click="refresh">Retry</button>
      </p>
      <FoodResultList :items="results" :create-text="createText" @select="select" @toggle-favorite="toggleFavorite" @create="openCreate" />
      <p v-if="!query && !loading && results.length === 0 && resultsQuery !== null" class="muted">
        No foods yet. Type a name to create one.
      </p>
    </template>

    <template v-else-if="mode === 'amount' && selected">
      <AmountPanel v-model="amount" :food="selected" :busy="busy" :errors="amountErrors" @save="saveAmount">
        <SaveStatus :state="saver.state.value" :error="saver.error.value" @retry="retry" />
      </AmountPanel>
      <RouterLink class="btn btn-small" :to="{ name: 'food', params: { id: selected.id } }">Edit food</RouterLink>
    </template>

    <template v-else-if="mode === 'create'">
      <FoodForm
        v-model="draft"
        mode="log"
        :errors="formErrors"
        :busy="busy"
        :lock-food="foodLocked"
        :lock-notice="lockNotice"
        save-label="Save food and entry"
        @blocked="formBlocked = $event"
        @save="saveNewFood"
      >
        <SaveStatus :state="saver.state.value" :error="saver.error.value" @retry="retry" />
      </FoodForm>
    </template>
  </main>
</template>
