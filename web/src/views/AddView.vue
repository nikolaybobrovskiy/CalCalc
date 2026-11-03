<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import SearchBox from '@/components/SearchBox.vue'
import FoodResultList from '@/components/FoodResultList.vue'
import AmountPanel, { type AmountValue } from '@/components/AmountPanel.vue'
import FoodForm from '@/components/FoodForm.vue'
import RetiredNotice from '@/components/RetiredNotice.vue'
import SaveStatus from '@/components/SaveStatus.vue'
import CameraButton from '@/components/CameraButton.vue'
import RecognitionResult, { type RecognitionState } from '@/components/RecognitionResult.vue'
import { ApiError, getHealth, recognize } from '@/api/client'
import { appSync } from '@/data/appSync'
import { setFavorite } from '@/data/repo'
import { marksOf } from '@/data/syncStatus'
import type { FoodSearchItem } from '@/api/types'
import { useFoodSearch } from '@/composables/useFoodSearch'
import { useRetireOnLeave } from '@/composables/useRetireOnLeave'
import { useSave } from '@/composables/useSave'
import { useToasts } from '@/composables/useToasts'
import { useUnsavedChanges } from '@/composables/useUnsavedChanges'
import { isValidDate, todayLocal, dateLabel } from '@/lib/date'
import { amountGramsFor, draftToInput, emptyDraft, errorsUnder, isPortionAmount, portionAmount, type FoodDraft } from '@/lib/foodDraft'
import { leaveWarning } from '@/lib/leaveWarning'
import { parseNumber } from '@/lib/nutrition'
import { PhotoUnusableError, resizeImage } from '@/lib/imageResize'
import { draftFromProposal, manufacturerText, matchProposal, type RecognitionMatch } from '@/lib/recognition'

const route = useRoute()
const router = useRouter()
const { show } = useToasts()

const date = computed(() => {
  const q = route.query.date
  return typeof q === 'string' && isValidDate(q) ? q : todayLocal()
})

const { query, results, resultsQuery, loading, error: searchError, refresh, stop: stopSearch } = useFoodSearch()
const searchBox = ref<InstanceType<typeof SearchBox> | null>(null)
const foodMarks = computed(() => marksOf(appSync.state, 'food'))

type Mode = 'search' | 'amount' | 'create'
const mode = ref<Mode>('search')
const selected = shallowRef<FoodSearchItem | null>(null)
const amount = ref<AmountValue>({ gramsText: '', fraction: null })
const draft = ref<FoodDraft>(emptyDraft())
/** A label's manufacturer name that matched none, offered by the form's picker as "Create '<name>'". */
const draftManufacturerText = ref('')
const clientErrors = ref<Record<string, string[]>>({})
/** Shown when Save or Retry is pressed with an empty or invalid amount. */
const amountError = ref<string | null>(null)

// The message belongs to the amount it was reported for, so a new amount clears it.
watch(amount, () => {
  amountError.value = null
})

/** The server's message about the create-and-log amount no longer applies once the amount, basis or weight changed. */
const staleServerAmount = ref(false)

// The create-and-log amount: a new value clears its message, so a corrected amount no longer shows it.
watch(() => [draft.value.amountGrams, draft.value.amountFraction, draft.value.standardPortion, draft.value.basis, draft.value.standardPortionGrams], () => {
  staleServerAmount.value = true
  if (clientErrors.value.grams || clientErrors.value.portionFraction) {
    clientErrors.value = { ...clientErrors.value, grams: [], portionFraction: [] }
  }
})

// One save (one entry id) per form: picking a food or opening the create form starts a new one.
const saver = shallowRef(useSave())
// Once a leave of this screen is accepted, the screen is finished (see useRetireOnLeave).
const { retired } = useRetireOnLeave(() => saver.value)
// A finished screen searches no more: a waiting search is dropped and nothing new is sent.
watch(retired, (isRetired) => {
  if (isRetired) {
    stopSearch()
    closeRecognition()
  }
}, { flush: 'sync' })
/** True while the form must not save or change: a save runs, or this screen was left. */
const busy = computed(() => retired.value || saver.value.state.value === 'saving')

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
watch(() => saver.value.state.value, (state) => {
  if (state === 'saving') {
    staleServerAmount.value = false
  }
})

const dirty = computed(() => !retired.value && (
  (mode.value === 'amount' && (amount.value.gramsText.trim() !== '' || amount.value.fraction !== defaultFraction(selected.value)))
  || mode.value === 'create'
  || saver.value.state.value === 'uncertain'
  || saver.value.state.value === 'failed'))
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
  const amountFromServer = staleServerAmount.value ? { grams: [], portionFraction: [] } : { grams: server.grams ?? [], portionFraction: server.portionFraction ?? [] }
  return { ...errorsUnder(server, 'newFood.'), ...amountFromServer, ...clientErrors.value }
})

function defaultFraction(item: FoodSearchItem | null): number | null {
  return item?.basis === 'PerPortion' ? 1 : null
}

function select(item: FoodSearchItem): void {
  if (retired.value) {
    return
  }
  startForm()
  selected.value = item
  // A per-portion food is logged in portions, and one portion is the default.
  amount.value = { gramsText: '', fraction: defaultFraction(item) }
  mode.value = 'amount'
}

function openCreate(text: string): void {
  if (retired.value) {
    return
  }
  startForm()
  draft.value = emptyDraft(text)
  draftManufacturerText.value = ''
  clientErrors.value = {}
  mode.value = 'create'
}

// ---- label photo (design items 53, 54) ------------------------------------------------------

/** Whether the server has Hermes settings; the camera button shows only then. */
const recognitionEnabled = ref(false)
const healthController = new AbortController()
onMounted(async () => {
  try {
    recognitionEnabled.value = (await getHealth(healthController.signal)).recognitionEnabled === true
  } catch {
    // Offline or no answer: label photos need the server, so the button stays hidden.
  }
})

/** null: idle. Otherwise shown in place of the results list. */
const recognition = shallowRef<RecognitionState | null>(null)
/** The device's manufacturer for the open result (its draft uses it). */
let recognitionMatch: RecognitionMatch | null = null
let recognitionController: AbortController | null = null

/** Stops a running recognition (its answer is then dropped) and closes the result. */
function closeRecognition(): void {
  recognitionController?.abort()
  recognitionController = null
  recognitionMatch = null
  recognition.value = null
}

function recognitionMessage(e: unknown): string {
  if (e instanceof PhotoUnusableError) {
    return e.message
  }
  if (e instanceof ApiError) {
    if (e.kind === 'unreachable') {
      return 'Server unreachable.'
    }
    return e.reason ? `${e.message} ${e.reason}` : e.message
  }
  return 'The label could not be read.'
}

async function onPhoto(file: File): Promise<void> {
  if (retired.value) {
    return
  }
  closeRecognition()
  const controller = new AbortController()
  recognitionController = controller
  recognition.value = { kind: 'recognizing' }
  try {
    // A photo that can't be used is not sent at all.
    const image = await resizeImage(file)
    if (controller.signal.aborted) {
      return
    }
    const answer = await recognize(image, controller.signal)
    const match = await matchProposal(answer.proposal)
    // Cancel, "Type it instead", typing or leaving dropped this request: a late answer is not shown.
    if (controller.signal.aborted) {
      return
    }
    recognitionMatch = match
    recognition.value = { kind: 'result', proposal: answer.proposal, candidates: match.candidates }
  } catch (e) {
    if (controller.signal.aborted) {
      return
    }
    recognition.value = { kind: 'error', message: recognitionMessage(e) }
  }
}

/** Cancel and "Type it instead": back to the search field. */
function typeInstead(): void {
  closeRecognition()
  void Promise.resolve().then(() => searchBox.value?.focus())
}

// Typing in the search box drops the recognition.
watch(query, () => {
  if (recognition.value) {
    closeRecognition()
  }
})

function selectMatch(item: FoodSearchItem): void {
  closeRecognition()
  select(item)
}

function createFromLabel(): void {
  const state = recognition.value
  if (retired.value || state?.kind !== 'result') {
    return
  }
  const manufacturer = recognitionMatch?.manufacturer ?? null
  closeRecognition()
  startForm()
  draft.value = draftFromProposal(state.proposal, manufacturer)
  draftManufacturerText.value = manufacturerText(state.proposal, manufacturer)
  clientErrors.value = {}
  mode.value = 'create'
}

onBeforeUnmount(() => {
  healthController.abort()
  closeRecognition()
})

/**
 * Enter in the search box: when the finished search found nothing and shows "Create '<text>'",
 * it opens the create form exactly as tapping that row does. With results, Enter does nothing new.
 */
function onSearchEnter(): void {
  // While a photo is read or its result is shown, the list is replaced and Enter does nothing.
  if (recognition.value) {
    return
  }
  if (createText.value) {
    openCreate(createText.value)
  }
}

function backToSearch(): void {
  if (retired.value) {
    return
  }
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

async function toggleFavorite(item: FoodSearchItem): Promise<void> {
  if (retired.value) {
    return
  }
  try {
    await setFavorite(item.id, !item.isFavorite)
  } catch (e) {
    // A screen that was left while the request ran says nothing more.
    if (!retired.value) {
      show(e instanceof ApiError ? e.message : 'Could not change the favourite.')
    }
  }
  if (retired.value) {
    return
  }
  await refresh()
}

function finish(): void {
  // The save's answer reaches this point a moment after useSave let it through; a leave accepted in
  // that moment has retired the screen, and the user's choice of screen wins.
  if (retired.value) {
    return
  }
  show('Saved')
  void router.push(date.value === todayLocal() ? { name: 'today' } : { name: 'day', params: { date: date.value } })
}

async function saveAmount(): Promise<void> {
  const food = selected.value
  // busy also covers a screen that was left: Save and Retry do nothing there.
  if (!food || busy.value) {
    return
  }
  const perPortion = food.basis === 'PerPortion'
  const fraction = amount.value.fraction
  const grams = fraction == null && !perPortion ? parseNumber(amount.value.gramsText) : null
  // The same checks as the disabled Save button, so Retry cannot send a bad amount.
  if (perPortion) {
    if (fraction == null || !Number.isFinite(fraction) || fraction <= 0) {
      amountError.value = 'Enter a number of portions.'
      return
    }
  } else if (fraction == null && (grams == null || !Number.isFinite(grams) || grams <= 0)) {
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
  // busy also covers a screen that was left: Save and Retry do nothing there. The same gate as the
  // form's Save button: Retry must not bypass a pending manufacturer.
  if (busy.value || formBlocked.value) {
    return
  }
  // A save on this device either stores the food and its entry together or stores nothing, so a
  // retry sends the form as it is now.
  const built = draftToInput(draft.value)
  const errors: Record<string, string[]> = { ...built.errors }
  const food = built.input
  // A per-portion food with no weight is logged as a fraction of its portion; otherwise grams (the weight when "Standard portion" is ticked).
  const fraction = portionAmount(draft.value)
  const grams = isPortionAmount(draft.value) ? null : amountGramsFor(draft.value)
  // The same checks as the server's amount rule; an empty amount would otherwise mean
  // "unchanged" in the follow-up PUT for an entry that already exists.
  if (isPortionAmount(draft.value)) {
    if (fraction == null) {
      errors.portionFraction = ['Enter a number of portions.']
    }
  } else if (grams == null || !Number.isFinite(grams) || grams <= 0) {
    errors.grams = ['Enter a number of grams.']
  }
  clientErrors.value = errors
  if (Object.keys(errors).length > 0) {
    return
  }
  const entry = await saver.value.saveEntry({
    date: date.value,
    foodId: null,
    newFood: food,
    grams,
    portionFraction: fraction,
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
      <button v-if="mode !== 'search'" type="button" class="btn btn-icon" aria-label="Back to search" :disabled="retired" @click="backToSearch">←</button>
      <RouterLink v-else class="btn btn-icon" aria-label="Back to the day" :to="date === todayLocal() ? { name: 'today' } : { name: 'day', params: { date } }">←</RouterLink>
      <h1>Add · {{ dateLabel(date) }}</h1>
    </header>

    <RetiredNotice v-if="retired" />

    <template v-if="mode === 'search'">
      <SearchBox ref="searchBox" v-model="query" autofocus :disabled="retired" @enter="onSearchEnter">
        <template #camera>
          <CameraButton :enabled="recognitionEnabled" :disabled="retired" @photo="onPhoto" />
        </template>
      </SearchBox>
      <RecognitionResult
        v-if="recognition"
        :state="recognition"
        :disabled="retired"
        @select="selectMatch"
        @create="createFromLabel"
        @cancel="typeInstead"
        @type-instead="typeInstead"
      />
      <template v-else>
        <p v-if="searchError" class="error-text">
          {{ searchError.kind === 'unreachable' ? 'Server unreachable.' : searchError.message }}
          <button type="button" class="btn btn-small" :disabled="retired" @click="refresh">Retry</button>
        </p>
        <FoodResultList :items="results" :create-text="createText" :marks="foodMarks" @select="select" @toggle-favorite="toggleFavorite" @create="openCreate" />
        <p v-if="!query && !loading && results.length === 0 && resultsQuery !== null" class="muted">
          No foods yet. Type a name to create one.
        </p>
      </template>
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
        :manufacturer-text="draftManufacturerText"
        :errors="formErrors"
        :busy="busy"
        :lock-food="busy"
        save-label="Save food and entry"
        @blocked="formBlocked = $event"
        @save="saveNewFood"
      >
        <SaveStatus :state="saver.state.value" :error="saver.error.value" @retry="retry" />
      </FoodForm>
    </template>
  </main>
</template>
