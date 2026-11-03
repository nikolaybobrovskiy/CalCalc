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
import BarcodeButton from '@/components/BarcodeButton.vue'
import BarcodeResult, { type BarcodeState } from '@/components/BarcodeResult.vue'
import RecognitionResult, { type RecognitionState } from '@/components/RecognitionResult.vue'
import { ApiError, getHealth, lookupOpenFoodFacts, recognize } from '@/api/client'
import { appSync } from '@/data/appSync'
import { findFoodByBarcode, findManufacturerByName, setFavorite } from '@/data/repo'
import { marksOf } from '@/data/syncStatus'
import type { FoodSearchItem, OpenFoodFactsLookup } from '@/api/types'
import { useFoodSearch } from '@/composables/useFoodSearch'
import { useRetireOnLeave } from '@/composables/useRetireOnLeave'
import { useSave } from '@/composables/useSave'
import { useToasts } from '@/composables/useToasts'
import { useUnsavedChanges } from '@/composables/useUnsavedChanges'
import { isValidDate, todayLocal, dateLabel } from '@/lib/date'
import {
  amountGramsFor,
  draftFromOpenFoodFacts,
  draftToInput,
  emptyDraft,
  errorsUnder,
  isPortionAmount,
  portionAmount,
  type FoodDraft,
} from '@/lib/foodDraft'
import { queryCodes } from '@/lib/barcode'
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
/** Set while the create form holds a product from Open Food Facts: its note and field marks. */
const draftOpenFoodFacts = shallowRef<Pick<OpenFoodFactsLookup, 'missing' | 'kcalFromKj' | 'unit'> | null>(null)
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
    closeBarcode()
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

/**
 * A typed barcode that no own food has, once the search for it finished: the list then ends with
 * the Open Food Facts lookup and "Create food with barcode" rows (design: Barcodes, typing a barcode).
 */
const typedBarcode = computed(() => {
  const codes = queryCodes(query.value)
  if (codes.length === 0 || loading.value || resultsQuery.value !== query.value) {
    return null
  }
  return results.value.some((item) => item.barcode != null && codes.includes(item.barcode)) ? null : codes[0]
})

/** "Create '<text>'" shows when a finished search for the typed text found nothing (not for a typed barcode). */
const createText = computed(() => {
  const text = query.value.trim()
  return text && !typedBarcode.value && !loading.value && resultsQuery.value === query.value && results.value.length === 0 ? text : null
})

/** The browser's online state, for the Open Food Facts row and the lookup. */
const online = ref(typeof navigator === 'undefined' ? true : navigator.onLine)
function onOnlineChange(): void {
  online.value = navigator.onLine
}
onMounted(() => {
  window.addEventListener('online', onOnlineChange)
  window.addEventListener('offline', onOnlineChange)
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
  draftOpenFoodFacts.value = null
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
  // A new label photo replaces a barcode lookup; its late answer is dropped.
  closeBarcode()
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

// Typing in the search box drops the recognition and a barcode lookup (a late answer is dropped).
watch(query, () => {
  if (recognition.value) {
    closeRecognition()
  }
  if (barcode.value || barcodeController) {
    closeBarcode()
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
  draftOpenFoodFacts.value = null
  clientErrors.value = {}
  mode.value = 'create'
}

// ---- barcode (design: Barcodes, lookup flow) ------------------------------------------------

/** null: idle. Otherwise shown in place of the results list. */
const barcode = shallowRef<BarcodeState | null>(null)
let barcodeController: AbortController | null = null

/** Stops a running lookup (its answer is then dropped) and closes the result. */
function closeBarcode(): void {
  barcodeController?.abort()
  barcodeController = null
  barcode.value = null
}

/**
 * A scanned or chosen code: an own food is picked as if tapped in the results (no connection
 * needed); otherwise Open Food Facts is asked through the server, which needs a connection.
 */
async function onBarcode(code: string): Promise<void> {
  if (retired.value) {
    return
  }
  closeRecognition()
  closeBarcode()
  const controller = new AbortController()
  barcodeController = controller
  let own: FoodSearchItem | null
  try {
    own = await findFoodByBarcode(code)
  } catch {
    // The device store could not be read: say so instead of asking Open Food Facts for an own food.
    if (!controller.signal.aborted && !retired.value) {
      barcode.value = { kind: 'error', code, message: 'Your foods could not be read on this device.' }
    }
    return
  }
  if (controller.signal.aborted || retired.value) {
    return
  }
  if (own) {
    barcodeController = null
    select(own)
    return
  }
  await lookUp(code, controller)
}

/** The Open Food Facts lookup of a code that no own food has. */
async function lookUp(code: string, controller = new AbortController()): Promise<void> {
  if (retired.value) {
    return
  }
  if (barcodeController !== controller) {
    closeBarcode()
    barcodeController = controller
  }
  if (!navigator.onLine) {
    barcode.value = { kind: 'offline', code }
    return
  }
  barcode.value = { kind: 'looking', code }
  let next: BarcodeState
  try {
    const result = await lookupOpenFoodFacts(code, controller.signal)
    if (controller.signal.aborted) {
      return
    }
    if (result.kind === 'found') {
      const brand = result.lookup.proposal.manufacturer?.trim() ?? ''
      const manufacturer = brand ? await findManufacturerByName(brand) : null
      // Cancel, typing or leaving dropped this request while the manufacturer was matched.
      if (controller.signal.aborted || retired.value) {
        return
      }
      openFromOpenFoodFacts(result.lookup, manufacturer, manufacturer ? '' : brand)
      return
    }
    next = result.kind === 'error' ? { kind: 'error', code, message: result.message } : { kind: result.kind, code }
  } catch (e) {
    if (controller.signal.aborted) {
      return
    }
    next = { kind: 'error', code, message: e instanceof ApiError ? e.message : 'The lookup failed.' }
  }
  barcode.value = next
}

function openFromOpenFoodFacts(lookup: OpenFoodFactsLookup, manufacturer: { id: string; name: string } | null, brandText: string): void {
  closeBarcode()
  startForm()
  draft.value = draftFromOpenFoodFacts(lookup, manufacturer)
  draftManufacturerText.value = brandText
  draftOpenFoodFacts.value = { missing: lookup.missing, kcalFromKj: lookup.kcalFromKj, unit: lookup.unit }
  clientErrors.value = {}
  mode.value = 'create'
}

/** "Create food with this barcode": the empty form with only the barcode (source Manual). */
function createWithBarcode(code: string): void {
  if (retired.value) {
    return
  }
  closeBarcode()
  openCreate('')
  draft.value.barcode = code
}

/** "Type it instead" from the scanner, and Cancel of a lookup: back to the search field. */
function backToTyping(): void {
  closeBarcode()
  void Promise.resolve().then(() => searchBox.value?.focus())
}

/** A new scan starts: a running lookup or label photo is dropped, so its late answer can't replace the scan. */
function startScan(): void {
  closeRecognition()
  closeBarcode()
}

onBeforeUnmount(() => {
  healthController.abort()
  closeRecognition()
  closeBarcode()
  window.removeEventListener('online', onOnlineChange)
  window.removeEventListener('offline', onOnlineChange)
})

/**
 * Enter in the search box: when the finished search found nothing and shows "Create '<text>'",
 * it opens the create form exactly as tapping that row does. With results, Enter does nothing new.
 */
function onSearchEnter(): void {
  // While a photo is read or its result is shown, the list is replaced and Enter does nothing.
  if (recognition.value || barcode.value) {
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
          <CameraButton :enabled="recognitionEnabled" :disabled="retired" @start="closeBarcode" @photo="onPhoto" />
          <BarcodeButton :disabled="retired" @start="startScan" @code="onBarcode" @type="backToTyping" />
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
      <BarcodeResult
        v-else-if="barcode"
        :state="barcode"
        :disabled="retired"
        @cancel="backToTyping"
        @create="createWithBarcode"
        @retry="lookUp"
        @scanned="onBarcode"
        @type-instead="backToTyping"
      />
      <template v-else>
        <p v-if="searchError" class="error-text">
          {{ searchError.kind === 'unreachable' ? 'Server unreachable.' : searchError.message }}
          <button type="button" class="btn btn-small" :disabled="retired" @click="refresh">Retry</button>
        </p>
        <FoodResultList
          :items="results"
          :create-text="createText"
          :marks="foodMarks"
          :barcode="typedBarcode"
          :online="online"
          @select="select"
          @toggle-favorite="toggleFavorite"
          @create="openCreate"
          @lookup="lookUp"
          @create-with-barcode="createWithBarcode"
        />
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
        :open-food-facts="draftOpenFoodFacts"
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
