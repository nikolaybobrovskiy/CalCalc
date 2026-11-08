<script setup lang="ts">
import { t } from '@/locale'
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
import VoiceEntryList from '@/components/VoiceEntryList.vue'
import { ApiError, getHealth, lookupOpenFoodFacts, recognize } from '@/api/client'
import { appSync } from '@/data/appSync'
import { localAccountId } from '@/data/db'
import { createEntry, findFoodByBarcode, findManufacturerByName, setFavorite } from '@/data/repo'
import { marksOf } from '@/data/syncStatus'
import type { EntryTextView, FoodSearchItem, OpenFoodFactsLookup } from '@/api/types'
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
import { resizeImage } from '@/lib/imageResize'
import { draftFromProposal, manufacturerText, matchProposal, recognitionMessage, type RecognitionMatch } from '@/lib/recognition'
import { defaultAmount, rowAmount, voiceRows as resolveVoiceRows, type VoiceRow } from '@/lib/voiceEntry'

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

type Mode = 'search' | 'amount' | 'create' | 'voice'
const mode = ref<Mode>('search')
const selected = shallowRef<FoodSearchItem | null>(null)
const amount = ref<AmountValue>({ gramsText: '', fraction: null })
const draft = ref<FoodDraft>(emptyDraft())
/** Voice entry (design item 77): the rows of the list, when the answer had more than one item. */
const voiceList = ref<VoiceRow[]>([])
/** The voice row whose food is being chosen in the search; null when none. */
const picking = ref<number | null>(null)
/** The amount form holds the one item of a voice answer: it counts as a change, and its notes show. */
const voiceAmount = ref(false)
/** That item's amount was said in millilitres. */
const voiceMl = ref(false)
const voiceSaving = ref(false)
const voiceError = ref<string | null>(null)
/** Counts the voice lists shown; a Save all of an older (discarded) list stops before its next write. */
let voiceRun = 0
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
  || mode.value === 'voice'
  || picking.value !== null
  || voiceAmount.value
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
  // Choosing a food for a voice row puts it in that row instead of opening the amount form.
  if (picking.value !== null) {
    pickFor(picking.value, item)
    return
  }
  startForm()
  voiceAmount.value = false
  voiceMl.value = false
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
 * Every explicit barcode lookup (scan, typed-code action or retry) checks the device database
 * first. An existing food is picked without a connection; only a miss asks Open Food Facts.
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

// ---- voice entry (design item 77) -------------------------------------------------------------

/**
 * The day screen opens this screen with the server's answer in the history state. It is read once
 * (and removed, so a reload or a later visit doesn't bring it back) and resolved against the
 * foods on this device: one matched item opens the amount form with the food and amount filled,
 * anything else opens the list. Nothing is saved until the user saves.
 */
onMounted(async () => {
  const state = window.history.state as { voice?: string; calcalcUserId?: string } | null
  const owner = localAccountId()
  // Older Back entries can survive logout and account changes; never infer their owner now.
  if (!owner || state?.calcalcUserId !== owner || typeof state.voice !== 'string') {
    return
  }
  let view: EntryTextView
  try {
    view = JSON.parse(state.voice) as EntryTextView
  } catch {
    return
  }
  window.history.replaceState({ ...state, voice: undefined }, '')
  const rows = await resolveVoiceRows(view)
  // The screen was left, or the user started something else, while the foods were looked up.
  if (retired.value || mode.value !== 'search' || rows.length === 0) {
    return
  }
  const [only] = rows
  if (rows.length === 1 && only.food) {
    startForm()
    selected.value = only.food
    amount.value = only.amount
    voiceAmount.value = true
    voiceMl.value = only.mlAsGrams
    mode.value = 'amount'
    return
  }
  voiceList.value = rows
  voiceRun++
  mode.value = 'voice'
})

/** "Change food" and "Find food": the search, with the spoken name typed in for a row without a food. */
function startPick(index: number): void {
  const row = voiceList.value[index]
  if (retired.value || !row) {
    return
  }
  closeRecognition()
  closeBarcode()
  picking.value = index
  mode.value = 'search'
  query.value = row.food ? '' : row.spokenName
  void Promise.resolve().then(() => searchBox.value?.focus())
}

function pickFor(index: number, item: FoodSearchItem): void {
  const rows = [...voiceList.value]
  const row = rows[index]
  picking.value = null
  if (row) {
    // A new food starts with the add form's default amount; the spoken unit no longer applies.
    rows[index] = { ...row, food: item, amount: defaultAmount(item), mlAsGrams: false }
    voiceList.value = rows
  }
  mode.value = 'voice'
}

/** Back from the search to the list, with the row unchanged. */
function stopPick(): void {
  picking.value = null
  mode.value = 'voice'
}

function updateRow(index: number, row: VoiceRow): void {
  const rows = [...voiceList.value]
  rows[index] = row
  voiceList.value = rows
  voiceError.value = null
}

function removeRow(index: number): void {
  voiceList.value = voiceList.value.filter((_, i) => i !== index)
  voiceError.value = null
}

function goToDay(): void {
  void router.push(date.value === todayLocal() ? { name: 'today' } : { name: 'day', params: { date: date.value } })
}

/** Cancel: everything from the voice entry is dropped and nothing is saved. */
function cancelVoice(): void {
  if (voiceSaving.value) {
    return
  }
  voiceRun++
  voiceList.value = []
  picking.value = null
  mode.value = 'search'
  goToDay()
}

/**
 * Save all: every row with a food is logged for the viewed day through the normal entry path
 * (the device's store and the outbox), each under its own entry id; rows without a food are not
 * saved. A saved row leaves the list, so a retry after an error saves only the rest.
 */
async function saveAll(): Promise<void> {
  if (busy.value || voiceSaving.value) {
    return
  }
  const foodRows = voiceList.value.filter((r) => r.food)
  if (foodRows.length === 0 || foodRows.some((r) => rowAmount(r.food!, r.amount) == null)) {
    voiceError.value = 'Enter an amount for every food, or remove it.'
    return
  }
  voiceSaving.value = true
  voiceError.value = null
  const mine = voiceRun
  let saved = 0
  try {
    for (const row of foodRows) {
      // A left screen or a discarded list saves nothing more.
      if (retired.value || mine !== voiceRun) {
        return
      }
      await createEntry({ id: row.id, date: date.value, foodId: row.food!.id, newFood: null, ...rowAmount(row.food!, row.amount)! })
      saved++
      voiceList.value = voiceList.value.filter((r) => r.id !== row.id)
    }
  } catch (e) {
    if (mine !== voiceRun) {
      return
    }
    const detail = e instanceof ApiError ? Object.values(e.fieldErrors).flat()[0] ?? e.message : null
    const reason = detail ? `: ${detail}` : '.'
    voiceError.value = saved > 0 ? `${saved} saved; the rest is not saved${reason}` : `Not saved${reason}`
    return
  } finally {
    voiceSaving.value = false
  }
  if (retired.value || mine !== voiceRun) {
    return
  }
  voiceList.value = []
  mode.value = 'search'
  show(saved === 1 ? 'Saved' : `Saved ${saved} entries`)
  goToDay()
}

/**
 * Enter in the search box: when the finished search found nothing and shows "Create '<text>'",
 * it opens the create form exactly as tapping that row does. With results, Enter does nothing new.
 */
function onSearchEnter(): void {
  // While a photo is read or its result is shown, the list is replaced and Enter does nothing.
  // While a food is chosen for a voice row, nothing is created.
  if (recognition.value || barcode.value || picking.value !== null) {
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
  // Back stays put while Save all writes; the list can be left once it has finished.
  if (voiceSaving.value) {
    return
  }
  // The voice list is dropped as a whole: nothing from it was saved.
  if (mode.value === 'voice' && voiceList.value.length > 0 && !window.confirm(t('Discard the foods from your voice entry?'))) {
    return
  }
  // Leaving drops this form and its entry id; a later save of the same food would get a new id.
  const question = leaveWarning(saver.value.state.value)
  if (question !== null && !window.confirm(t(question))) {
    return
  }
  // The user chose to leave, so the attempt stops here instead of acting on the search screen.
  saver.value.discard()
  voiceRun++
  voiceList.value = []
  voiceAmount.value = false
  voiceMl.value = false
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
      <button v-if="picking !== null" type="button" class="btn btn-icon" :aria-label="t('Back to the voice list')" :disabled="retired" @click="stopPick">←</button>
      <button v-else-if="mode !== 'search'" type="button" class="btn btn-icon" :aria-label="t('Back to search')" :disabled="retired || voiceSaving" @click="backToSearch">←</button>
      <RouterLink v-else class="btn btn-icon" :aria-label="t('Back to the day')" :to="date === todayLocal() ? { name: 'today' } : { name: 'day', params: { date } }">←</RouterLink>
      <h1>{{ t('Add ·') }} {{ dateLabel(date) }}</h1>
    </header>

    <RetiredNotice v-if="retired" />

    <template v-if="mode === 'search'">
      <p v-if="picking !== null" class="muted" data-test="voice-picking">
        {{ t('Choose the food for “{name}”.', { name: voiceList[picking]?.spokenName ?? '' }) }}
        <button type="button" class="btn btn-small" :disabled="retired" data-test="voice-pick-cancel" @click="stopPick">{{ t('Back to the list') }}</button>
      </p>
      <SearchBox ref="searchBox" v-model="query" autofocus :disabled="retired" @enter="onSearchEnter">
        <template v-if="picking === null" #camera>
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
        @retry="onBarcode"
        @scanned="onBarcode"
        @type-instead="backToTyping"
      />
      <template v-else>
        <p v-if="searchError" class="error-text">
          {{ t(searchError.kind === 'unreachable' ? 'Server unreachable.' : searchError.message) }}
          <button type="button" class="btn btn-small" :disabled="retired" @click="refresh">{{ t('Retry') }}</button>
        </p>
        <FoodResultList
          :items="results"
          :create-text="picking === null ? createText : null"
          :marks="foodMarks"
          :barcode="picking === null ? typedBarcode : null"
          :online="online"
          @select="select"
          @toggle-favorite="toggleFavorite"
          @create="openCreate"
          @lookup="onBarcode"
          @create-with-barcode="createWithBarcode"
        />
        <p v-if="!query && !loading && results.length === 0 && resultsQuery !== null" class="muted"> {{ t('No foods yet. Type a name to create one.') }} </p>
      </template>
    </template>

    <template v-else-if="mode === 'amount' && selected">
      <p v-if="voiceAmount" class="muted" data-test="voice-note">{{ t('From your voice: check the amount, then save.') }}</p>
      <p v-if="voiceAmount && voiceMl" class="muted" data-test="voice-ml">{{ t('ml counted as g') }}</p>
      <AmountPanel v-model="amount" :food="selected" :busy="busy" :errors="amountErrors" @save="saveAmount">
        <SaveStatus :state="saver.state.value" :error="saver.error.value" @retry="retry" />
      </AmountPanel>
      <RouterLink class="btn btn-small" :to="{ name: 'food', params: { id: selected.id } }">{{ t('Edit food') }}</RouterLink>
    </template>

    <VoiceEntryList
      v-else-if="mode === 'voice'"
      :rows="voiceList"
      :busy="busy || voiceSaving"
      :error="voiceError"
      @update="updateRow"
      @remove="removeRow"
      @change="startPick"
      @save="saveAll"
      @cancel="cancelVoice"
    />

    <template v-else-if="mode === 'create'">
      <FoodForm
        v-model="draft"
        mode="log"
        :manufacturer-text="draftManufacturerText"
        :open-food-facts="draftOpenFoodFacts"
        :recognition-enabled="recognitionEnabled"
        :errors="formErrors"
        :busy="busy"
        :lock-food="busy"
        :save-label="t('Save food and entry')"
        @blocked="formBlocked = $event"
        @photo-filled="draftOpenFoodFacts = null"
        @save="saveNewFood"
      >
        <SaveStatus :state="saver.state.value" :error="saver.error.value" @retry="retry" />
      </FoodForm>
    </template>
  </main>
</template>
