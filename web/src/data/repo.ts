// The screens read and write through this module: the device's own copy in IndexedDB (db.ts).
// Every write is checked with the item 16a rules, stored, and leaves an operation in the outbox
// that the sync engine (sync.ts) pushes when the server can be reached. The function names and
// shapes follow the older HTTP calls, so a screen only swaps the import.
import { ApiError, deleteServerEntry, getServerDay, updateServerEntry, type ApiResponse } from '@/api/client'
import { Kernel } from '@/core'
import type {
  DayView,
  EntryCreate,
  EntryState,
  EntryUpdate,
  EntryView,
  FoodInput,
  FoodSearchItem,
  FavoriteState,
  FoodState,
  FoodView,
  GoalBalance,
  ManufacturerView,
  NutritionValues,
  PushOp,
  QuickInput,
  ServerDayView,
  ServerEntryView,
} from '@/api/types'
import { addDays, todayLocal } from '@/lib/date'
import { normalizeBarcode, queryCodes } from '@/lib/barcode'
import { forEntry, forPortionFraction, gramsFromFraction, per100g } from '@/lib/nutrition'
import { newUuid } from '@/lib/uuid'
import { notifyLocalWrite } from './changes'
import {
  entryKey,
  favoriteKey,
  foodKey,
  manufacturerKey,
  META_KEY,
  readTx,
  transact,
  type ItemKey,
  type LocalEntry,
  type LocalFood,
  type LocalManufacturer,
  type OutboxRecord,
  type ReadTx,
  type WriteTx,
} from './db'
import { normalizeSearch } from './text'
import {
  MAX_FOOD_NAME,
  addError,
  checkGramsFromFraction,
  checkName,
  hasErrors,
  validateEntryCreate,
  validateEntryUpdate,
  validateFoodInput,
  type FieldErrors,
} from './validation'

/** The device keeps entries of the last 30 days, today included. */
export const WINDOW_DAYS = 30

/** The first day of the window: 29 days before `today`. */
export function windowStart(today: string = todayLocal()): string {
  return addDays(today, -(WINDOW_DAYS - 1))
}

export const NOT_AVAILABLE_OFFLINE = 'Not available offline'
/** Entries of days before the window change only on the server, so they need a connection. */
export const OLDER_DAY_OFFLINE = 'Not available offline: an entry older than 30 days can only be changed online.'

const VALIDATION_TITLE = 'One or more validation errors occurred.'
const QUICK_NAME = 'Quick entry'
export const SEARCH_LIMIT_MAX = 50
const MANUFACTURER_SEARCH_LIMIT = 20

/** The server calls for days before the window, which the device does not keep. */
interface RepoConfig {
  /** Loads a day older than the window from the server. */
  loadServerDay: (date: string, signal?: AbortSignal) => Promise<ServerDayView>
  /** Changes an entry the device does not keep, on the server. */
  updateServerEntry: (id: string, body: EntryUpdate, signal?: AbortSignal) => Promise<ServerEntryView>
  /** Deletes an entry the device does not keep, on the server. */
  deleteServerEntry: (id: string, signal?: AbortSignal) => Promise<void>
  isOnline: () => boolean
}

let config: RepoConfig = {
  loadServerDay: getServerDay,
  updateServerEntry,
  deleteServerEntry,
  isOnline: () => navigator.onLine,
}

/** Replaces the server calls for older days (tests). */
export function configureRepo(change: Partial<RepoConfig>): void {
  config = { ...config, ...change }
}

// ---- helpers --------------------------------------------------------------------------------

function nowIso(): string {
  return new Date().toISOString()
}

function validationError(errors: FieldErrors): ApiError {
  return new ApiError('validation', VALIDATION_TITLE, 400, errors)
}

function notFound(message: string): ApiError {
  return new ApiError('server', message, 404)
}

/** Sums stored entry totals via the AK0 WASM core (exact decimal96 accumulation, zero float noise). */
function sumTotals(entries: NutritionValues[]): NutritionValues {
  let acc: NutritionValues = { kcal: 0, protein: 0, fat: 0, carbs: 0 }
  for (const entry of entries) {
    acc = Kernel.addNutritionTotals(acc, {
      kcal: entry.kcal,
      protein: entry.protein,
      fat: entry.fat,
      carbs: entry.carbs,
    })
  }
  return Kernel.finalizeDayTotals(acc)
}

function isPortionOnly(food: Pick<LocalFood, 'basis' | 'standardPortionGrams'>): boolean {
  return Kernel.isPortionOnly(food.basis === 'PerPortion', food.standardPortionGrams != null)
}

export function foodState(food: LocalFood): FoodState {
  return {
    uid: food.uid,
    name: food.name,
    manufacturerUid: food.manufacturerUid,
    basis: food.basis,
    kcal: food.kcal,
    protein: food.protein,
    fat: food.fat,
    carbs: food.carbs,
    standardPortionGrams: food.standardPortionGrams,
    isArchived: food.isArchived,
    source: food.source,
    portions: food.portions.map((p) => ({ uid: p.uid, name: p.name, grams: p.grams })),
    barcode: food.barcode ?? null,
  }
}

/** The user's own flag of a food; sent apart from the shared food. */
export function favoriteState(food: LocalFood): FavoriteState {
  return { foodUid: food.uid, isFavorite: food.isFavorite }
}

export function entryState(entry: LocalEntry): EntryState {
  const quick: QuickInput | null = entry.kind === 'Quick'
    ? { kcal: entry.kcal, protein: entry.protein, fat: entry.fat, carbs: entry.carbs, note: entry.note }
    : null
  return {
    id: entry.id,
    date: entry.date,
    kind: entry.kind,
    foodUid: entry.kind === 'Quick' ? null : entry.foodUid,
    foodName: entry.kind === 'Quick' ? null : entry.foodName,
    grams: entry.grams,
    portionFraction: entry.portionFraction,
    kcalPer100g: entry.kcalPer100g,
    proteinPer100g: entry.proteinPer100g,
    fatPer100g: entry.fatPer100g,
    carbsPer100g: entry.carbsPer100g,
    kcalPerPortion: entry.kcalPerPortion,
    proteinPerPortion: entry.proteinPerPortion,
    fatPerPortion: entry.fatPerPortion,
    carbsPerPortion: entry.carbsPerPortion,
    quick,
  }
}

/** The name an outbox record and its toasts use for an item. */
function entryName(entry: LocalEntry): string {
  return entry.foodName
}

/**
 * Adds an operation to the outbox. The first pending change of an item keeps the item as it was
 * (`before`, the last server copy, or null for an item made on this device) as its shadow, so a
 * rejected change can be discarded and an overwritten one replaced. A new change replaces a
 * rejected change of the same item: each operation carries the whole item, so the new one holds
 * everything the rejected one did (this is how a rejected change is fixed). The shadow stays.
 */
async function enqueue(
  tx: WriteTx,
  itemKey: ItemKey,
  name: string,
  before: LocalFood | LocalManufacturer | LocalEntry | null,
  op: Omit<PushOp, 'opId' | 'editedAt' | 'manufacturer' | 'food' | 'entry' | 'entryId'> & Partial<PushOp>,
): Promise<void> {
  const outbox = tx.objectStore('outbox')
  const earlier = await outbox.index('itemKey').getAll(itemKey)
  if (earlier.length === 0) {
    await tx.objectStore('shadows').put({ itemKey, row: before })
  }
  for (const record of earlier) {
    if (record.status === 'rejected') {
      await outbox.delete(record.seq!)
    }
  }
  const opId = newUuid()
  const record: OutboxRecord = {
    opId,
    itemKey,
    name,
    op: {
      opId,
      editedAt: nowIso(),
      manufacturer: null,
      food: null,
      entry: null,
      entryId: null,
      ...op,
    },
    status: 'pending',
    errors: null,
  }
  await tx.objectStore('outbox').add(record)
}

async function manufacturerNames(tx: ReadTx | WriteTx): Promise<Map<string, string>> {
  const all = await tx.objectStore('manufacturers').getAll()
  return new Map(all.map((m) => [m.uid, m.name]))
}

function toSearchItem(food: LocalFood, makers: Map<string, string>): FoodSearchItem {
  return {
    id: food.uid,
    name: food.name,
    manufacturerId: food.manufacturerUid,
    manufacturerName: food.manufacturerUid ? (makers.get(food.manufacturerUid) ?? null) : null,
    isFavorite: food.isFavorite,
    basis: food.basis,
    kcal: food.kcal,
    protein: food.protein,
    fat: food.fat,
    carbs: food.carbs,
    standardPortionGrams: food.standardPortionGrams,
    portions: food.portions.map((p) => ({ id: p.uid, name: p.name, grams: p.grams })),
    barcode: food.barcode ?? null,
  }
}

function toFoodView(food: LocalFood, makers: Map<string, string>): FoodView {
  return { ...toSearchItem(food, makers), source: food.source, isArchived: food.isArchived }
}

function toEntryView(entry: LocalEntry, foods: Map<string, LocalFood>, makers: Map<string, string>): EntryView {
  const food = entry.foodUid ? foods.get(entry.foodUid) : undefined
  return {
    id: entry.id,
    date: entry.date,
    kind: entry.kind,
    foodId: entry.foodUid,
    foodName: entry.foodName,
    note: entry.note,
    manufacturerName: food?.manufacturerUid ? (makers.get(food.manufacturerUid) ?? null) : null,
    grams: entry.grams,
    portionFraction: entry.portionFraction,
    kcal: entry.kcal,
    protein: entry.protein,
    fat: entry.fat,
    carbs: entry.carbs,
    kcalPerPortion: entry.kcalPerPortion,
    proteinPerPortion: entry.proteinPerPortion,
    fatPerPortion: entry.fatPerPortion,
    carbsPerPortion: entry.carbsPerPortion,
    kcalPer100g: entry.kcalPer100g,
    proteinPer100g: entry.proteinPer100g,
    fatPer100g: entry.fatPer100g,
    carbsPer100g: entry.carbsPer100g,
  }
}

async function entryViewIn(tx: ReadTx | WriteTx, entry: LocalEntry): Promise<EntryView> {
  const foods = new Map<string, LocalFood>()
  if (entry.foodUid) {
    const food = await tx.objectStore('foods').get(entry.foodUid)
    if (food) {
      foods.set(food.uid, food)
    }
  }
  return toEntryView(entry, foods, await manufacturerNames(tx))
}

function byLoggedAt(a: LocalEntry, b: LocalEntry): number {
  if (a.loggedAt !== b.loggedAt) {
    return a.loggedAt < b.loggedAt ? -1 : 1
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

// ---- entry values ---------------------------------------------------------------------------

/** Sets the amount, snapshot and totals of a food entry from a food, like the create endpoint. */
function applyFoodAmount(entry: LocalEntry, food: LocalFood, grams: number | null, fraction: number | null): void {
  if (isPortionOnly(food)) {
    const onePortion = { kcal: food.kcal, protein: food.protein, fat: food.fat, carbs: food.carbs }
    applyPortionFraction(entry, onePortion, fraction!)
    return
  }
  applyGrams(entry, per100g(food), fraction != null ? gramsFromFraction(food.standardPortionGrams!, fraction) : grams!, fraction)
}

function applyGrams(entry: LocalEntry, snapshot: NutritionValues, grams: number, fraction: number | null): void {
  entry.grams = grams
  entry.portionFraction = fraction
  entry.kcalPer100g = snapshot.kcal
  entry.proteinPer100g = snapshot.protein
  entry.fatPer100g = snapshot.fat
  entry.carbsPer100g = snapshot.carbs
  entry.kcalPerPortion = null
  entry.proteinPerPortion = null
  entry.fatPerPortion = null
  entry.carbsPerPortion = null
  Object.assign(entry, forEntry(snapshot, grams))
}

function applyPortionFraction(entry: LocalEntry, onePortion: NutritionValues, fraction: number): void {
  entry.grams = null
  entry.portionFraction = fraction
  entry.kcalPer100g = null
  entry.proteinPer100g = null
  entry.fatPer100g = null
  entry.carbsPer100g = null
  entry.kcalPerPortion = onePortion.kcal
  entry.proteinPerPortion = onePortion.protein
  entry.fatPerPortion = onePortion.fat
  entry.carbsPerPortion = onePortion.carbs
  const totals = forPortionFraction({ ...onePortion, basis: 'PerPortion', standardPortionGrams: null }, fraction)
  Object.assign(entry, totals)
}

function applyQuick(entry: LocalEntry, quick: QuickInput): void {
  const note = quick.note?.trim() ? quick.note.trim() : null
  entry.note = note
  entry.foodName = note ?? QUICK_NAME
  entry.kcal = quick.kcal!
  entry.protein = quick.protein ?? 0
  entry.fat = quick.fat ?? 0
  entry.carbs = quick.carbs ?? 0
}

function blankEntry(id: string, date: string, kind: 'Food' | 'Quick', now: string): LocalEntry {
  return {
    id,
    date,
    kind,
    foodUid: null,
    foodName: '',
    note: null,
    grams: null,
    portionFraction: null,
    kcal: 0,
    protein: 0,
    fat: 0,
    carbs: 0,
    kcalPerPortion: null,
    proteinPerPortion: null,
    fatPerPortion: null,
    carbsPerPortion: null,
    kcalPer100g: null,
    proteinPer100g: null,
    fatPer100g: null,
    carbsPer100g: null,
    loggedAt: now,
    editedAt: now,
    deletedAt: null,
  }
}

/** Checks the amount for a food at logging time, like CheckAmountForFood on the server. */
function checkAmountForFood(errors: FieldErrors, food: LocalFood, grams: number | null, fraction: number | null): void {
  if (errors.grams || errors.portionFraction) {
    return
  }
  if (isPortionOnly(food)) {
    if (grams != null) {
      addError(errors, 'grams', 'This food has no weight; enter the amount as a portion fraction.')
    }
    return
  }
  if (fraction == null) {
    return
  }
  if (food.standardPortionGrams == null) {
    addError(errors, 'portionFraction', 'The food has no standard portion weight.')
  } else {
    checkGramsFromFraction(errors, food.standardPortionGrams, fraction)
  }
}

/** The manufacturer of a food write must exist and not be archived, unless the food already has it. */
async function checkManufacturer(tx: WriteTx, uid: string | null, currentUid: string | null, errors: FieldErrors, key: string): Promise<void> {
  if (uid == null) {
    return
  }
  const manufacturer = await tx.objectStore('manufacturers').get(uid)
  if (!manufacturer) {
    addError(errors, key, 'The manufacturer does not exist.')
  } else if (manufacturer.isArchived && uid !== currentUid) {
    addError(errors, key, 'The manufacturer is archived.')
  }
}

/** A portion id in a food write must belong to that food (a new food has none) and appear once. */
function checkPortionIds(food: LocalFood | null, input: FoodInput, errors: FieldErrors, prefix: string): void {
  const seen = new Set<string>()
  input.portions.forEach((portion, i) => {
    if (portion.id == null) {
      return
    }
    if (!food || !food.portions.some((p) => p.uid === portion.id) || seen.has(portion.id)) {
      addError(errors, `${prefix}portions[${i}].id`, 'The portion does not exist for this food.')
    }
    seen.add(portion.id)
  })
}

/** Copies a checked input onto a food; portions keep their uid, new ones get one. */
function applyFoodInput(food: LocalFood, input: FoodInput): void {
  food.name = input.name!.trim()
  food.searchName = normalizeSearch(food.name)
  food.manufacturerUid = input.manufacturerId
  food.basis = input.basis!
  food.kcal = input.kcal!
  food.protein = input.protein!
  food.fat = input.fat!
  food.carbs = input.carbs!
  food.standardPortionGrams = input.standardPortionGrams
  food.isFavorite = input.isFavorite
  food.source = input.source!
  food.portions = input.portions.map((p) => ({ uid: p.id ?? newUuid(), name: p.name!.trim(), grams: p.grams! }))
  food.barcode = normalizeBarcode(input.barcode).code
}

/** The foods that are not archived with one of `codes`, other than `exceptUid`. */
async function foodsWithBarcode(tx: ReadTx | WriteTx, codes: string[], exceptUid: string | null = null): Promise<LocalFood[]> {
  const found: LocalFood[] = []
  for (const code of codes) {
    for (const food of await tx.objectStore('foods').index('barcode').getAll(code)) {
      if (!food.isArchived && food.uid !== exceptUid && !found.some((f) => f.uid === food.uid)) {
        found.push(food)
      }
    }
  }
  return found
}

/**
 * A barcode must not be on another food that is not archived (design: Barcodes); the message
 * names that food, like the server's. An archived food being written is not checked, as on the
 * server. Skipped when the barcode itself is already reported.
 */
async function checkBarcodeUnique(
  tx: WriteTx, input: FoodInput, selfUid: string | null, selfArchived: boolean, errors: FieldErrors, key: string,
): Promise<void> {
  const code = normalizeBarcode(input.barcode).code
  if (code == null || selfArchived || errors[key]) {
    return
  }
  const [other] = sortFoods(await foodsWithBarcode(tx, [code], selfUid), '')
  if (other) {
    const maker = other.manufacturerUid ? (await tx.objectStore('manufacturers').get(other.manufacturerUid))?.name : undefined
    addError(errors, key, `${maker ? `${other.name} · ${maker}` : other.name} already has this barcode`)
  }
}

function newFoodRow(now: string): LocalFood {
  return {
    uid: newUuid(),
    name: '',
    searchName: '',
    manufacturerUid: null,
    isFavorite: false,
    basis: 'Per100g',
    kcal: 0,
    protein: 0,
    fat: 0,
    carbs: 0,
    standardPortionGrams: null,
    source: 'Manual',
    useCount: 0,
    lastUsedAt: null,
    isArchived: false,
    editedAt: now,
    portions: [],
    barcode: null,
  }
}

// ---- days and entries -----------------------------------------------------------------------

// Match the server's Date.DayNumber (0001-01-01 = 0), independent of local DST transitions.
function dayNumber(date: string): number {
  return (Date.parse(date) - Date.parse('0001-01-01')) / 86_400_000
}

async function localBalance(tx: ReadTx, date: string): Promise<GoalBalance | null> {
  const snapshot = (await tx.objectStore('meta').get(META_KEY))?.balance
  if (!snapshot || date < snapshot.from || date < snapshot.goal.startDate) return null
  const { days, startDate } = snapshot.goal
  const plan = {
    mon: days.monday, tue: days.tuesday, wed: days.wednesday, thu: days.thursday,
    fri: days.friday, sat: days.saturday, sun: days.sunday,
  }
  // Use the last synced cutoff, not today's rolling window: days that aged out
  // while offline have not yet been included in the server's prefix.
  const rows = await tx.objectStore('entries').index('date').getAll(IDBKeyRange.bound(startDate, date))
  let actual = { kcal: snapshot.prior, protein: 0, fat: 0, carbs: 0 }
  const waiting = new Set<ItemKey>()
  if (startDate < snapshot.from) {
    // A pending edit can cross the cutoff in either direction. Replace the old
    // contribution in the prefix once per entry, not once per queued operation.
    const shadows = await tx.objectStore('shadows').getAll(IDBKeyRange.bound(entryKey(''), entryKey('\uffff')))
    for (const { itemKey, row } of shadows) {
      waiting.add(itemKey)
      if (row && 'date' in row && !row.deletedAt && row.date >= startDate && row.date < snapshot.from) {
        actual = Kernel.addNutritionTotals(actual, { kcal: -row.kcal, protein: 0, fat: 0, carbs: 0 })
      }
    }
  }
  for (const row of rows) {
    if (!row.deletedAt && (row.date >= snapshot.from || waiting.has(entryKey(row.id)))) {
      actual = Kernel.addNutritionTotals(actual, row)
    }
  }
  const balance = Kernel.goalBalance(plan, dayNumber(startDate), dayNumber(date), actual.kcal)
  return { ...balance, startDate, daysElapsed: Number(balance.daysElapsed), actualKcal: actual.kcal }
}

/**
 * A day: entries in logging order and totals summed from the stored entry totals. Days in the
 * window come from the device. A day before the window comes from the server and is not stored on
 * the device (the copy keeps only the window); the device's own waiting changes are laid over it,
 * for an entry that left the window while its change waited. Offline it fails with "Not available
 * offline".
 */
export async function getDay(date: string, signal?: AbortSignal): Promise<DayView> {
  if (date >= windowStart()) {
    return readTx(async (tx) => {
      const rows = (await tx.objectStore('entries').index('date').getAll(date)).filter((e) => !e.deletedAt).sort(byLoggedAt)
      const day = await dayView(tx, date, rows)
      return { ...day, calorieGoal: await localBalance(tx, date) }
    })
  }

  let server: ServerDayView
  try {
    server = await config.loadServerDay(date, signal)
  } catch (error) {
    if (error instanceof ApiError && error.kind === 'unreachable') {
      throw new ApiError('unreachable', NOT_AVAILABLE_OFFLINE, error.status)
    }
    throw error
  }
  return readTx(async (tx) => {
    const outbox = await tx.objectStore('outbox').getAll()
    const waiting = new Set(outbox.map((r) => r.itemKey))
    const entries = tx.objectStore('entries')
    const views: EntryView[] = []
    const local: LocalEntry[] = []
    const seen = new Set<string>()
    for (const view of server.entries) {
      seen.add(view.id)
      if (waiting.has(entryKey(view.id))) {
        const row = await entries.get(view.id)
        if (row && !row.deletedAt && row.date === date) {
          local.push(row)
        }
        continue
      }
      views.push(fromServerView(view))
    }
    // Entries this device moved to this day, or logged on it, that the server doesn't have yet.
    for (const row of await entries.index('date').getAll(date)) {
      if (!seen.has(row.id) && !row.deletedAt && waiting.has(entryKey(row.id))) {
        local.push(row)
      }
    }
    views.push(...(await dayView(tx, date, local)).entries)
    return { date, totals: sumTotals(views), entries: views, calorieGoal: server.calorieGoal }
  })
}

/** An entry as the server's older endpoints send it, with the food's uid as its id. */
function fromServerView(view: ServerEntryView): EntryView {
  const { foodUid, ...rest } = view
  return { ...rest, kind: view.kind ?? 'Food', note: view.note ?? null, foodId: foodUid }
}

async function dayView(tx: ReadTx | WriteTx, date: string, rows: LocalEntry[]): Promise<DayView> {
  const foods = new Map<string, LocalFood>()
  for (const row of rows) {
    if (row.foodUid && !foods.has(row.foodUid)) {
      const food = await tx.objectStore('foods').get(row.foodUid)
      if (food) {
        foods.set(food.uid, food)
      }
    }
  }
  const makers = await manufacturerNames(tx)
  return { date, totals: sumTotals(rows), entries: rows.map((r) => toEntryView(r, foods, makers)) }
}

/**
 * Logs an entry: from a food, from a new food (created with it), or a quick entry. `201` for a new
 * entry, `200` with the stored entry when the id is already logged; a deleted id is a `409`.
 */
export async function createEntry(body: EntryCreate, _signal?: AbortSignal): Promise<ApiResponse<EntryView>> {
  const result = await transact(async (tx) => {
    const entries = tx.objectStore('entries')
    const existing = await entries.get(body.id)
    if (existing?.deletedAt) {
      throw new ApiError('server', `Entry ${body.id} was deleted.`, 409)
    }
    if (existing) {
      return { status: 200, data: await entryViewIn(tx, existing), written: false }
    }

    const errors = validateEntryCreate(body)
    const now = nowIso()

    if (body.quick) {
      if (hasErrors(errors)) {
        throw validationError(errors)
      }
      const entry = blankEntry(body.id, body.date, 'Quick', now)
      applyQuick(entry, body.quick)
      await entries.add(entry)
      await enqueue(tx, entryKey(entry.id), entryName(entry), null, { type: 'UpsertEntry', entry: entryState(entry) })
      return { status: 201, data: await entryViewIn(tx, entry), written: true }
    }

    let food: LocalFood | null = null
    if (body.foodId != null && body.newFood == null) {
      food = (await tx.objectStore('foods').get(body.foodId)) ?? null
      if (!food) {
        addError(errors, 'foodId', 'The food does not exist.')
      } else if (food.isArchived) {
        addError(errors, 'foodId', 'The food is archived.')
      }
    } else if (body.newFood != null && body.foodId == null) {
      await checkManufacturer(tx, body.newFood.manufacturerId, null, errors, 'newFood.manufacturerId')
      checkPortionIds(null, body.newFood, errors, 'newFood.')
      await checkBarcodeUnique(tx, body.newFood, null, false, errors, 'newFood.barcode')
      if (!hasErrors(errors)) {
        food = newFoodRow(now)
        applyFoodInput(food, body.newFood)
      }
    }
    if (food) {
      checkAmountForFood(errors, food, body.grams, body.portionFraction)
    }
    if (hasErrors(errors)) {
      throw validationError(errors)
    }

    const isNewFood = body.newFood != null
    const entry = blankEntry(body.id, body.date, 'Food', now)
    applyFoodAmount(entry, food!, body.grams, body.portionFraction)
    entry.foodUid = food!.uid
    entry.foodName = food!.name

    // The device counts the use at once so search ranks the food; the server keeps its own count.
    const before = isNewFood ? null : structuredClone(food!)
    food!.useCount += 1
    if (food!.lastUsedAt == null || food!.lastUsedAt < now) {
      food!.lastUsedAt = now
    }
    await tx.objectStore('foods').put(food!)
    if (isNewFood) {
      await enqueue(tx, foodKey(food!.uid), food!.name, before, { type: 'UpsertFood', food: foodState(food!) })
      if (food!.isFavorite) {
        // The flag is the logging user's own: it goes after the food and before the entry.
        await enqueue(tx, favoriteKey(food!.uid), food!.name, null, { type: 'SetFavorite', favorite: favoriteState(food!) })
      }
    }
    await entries.add(entry)
    await enqueue(tx, entryKey(entry.id), entryName(entry), null, { type: 'UpsertEntry', entry: entryState(entry) })
    return { status: 201, data: await entryViewIn(tx, entry), written: true }
  })
  if (result.written) {
    notifyLocalWrite()
  }
  return { status: result.status, data: result.data }
}

/**
 * True when a stored entry is dated before the window and no change of it waits: it left the window
 * and no sync has dropped it yet. The copy is dropped here, and the caller treats the entry as one
 * the device does not keep, so a change goes to the server (and is refused offline).
 */
async function leftWindow(tx: WriteTx, entry: LocalEntry): Promise<boolean> {
  if (entry.date >= windowStart() || (await tx.objectStore('outbox').index('itemKey').count(entryKey(entry.id))) > 0) {
    return false
  }
  await tx.objectStore('entries').delete(entry.id)
  return true
}

/**
 * Changes an entry's date and optionally its amount, like `PUT /api/entries/{id}`: an amount is
 * recomputed from the entry's own snapshot; a fraction uses the food's current standard portion
 * only to get grams. A quick entry takes `quick`. An entry the device does not keep (a day before
 * the window) is changed on the server instead (see `updateOlderEntry`).
 */
export async function updateEntry(id: string, body: EntryUpdate, signal?: AbortSignal): Promise<EntryView> {
  const view = await transact(async (tx) => {
    const entries = tx.objectStore('entries')
    const entry = await entries.get(id)
    if (!entry) {
      return null
    }
    if (entry.deletedAt) {
      throw notFound(`Entry ${id} does not exist.`)
    }
    if (await leftWindow(tx, entry)) {
      return null
    }
    const errors = validateEntryUpdate(body)
    let food: LocalFood | undefined
    if (!hasErrors(errors) && entry.kind === 'Quick') {
      if (body.grams != null || body.portionFraction != null) {
        addError(errors, 'grams', 'A quick entry has no grams or portion fraction.')
      } else if (body.quick && body.quick.kcal == null) {
        addError(errors, 'quick.kcal', 'Required.')
      }
    } else if (!hasErrors(errors) && body.quick) {
      addError(errors, 'quick', 'This entry has a food; quick values are only for a quick entry.')
    } else if (!hasErrors(errors) && entry.grams == null && body.grams != null) {
      addError(errors, 'grams', 'This entry is logged in portions and has no weight; enter a portion fraction.')
    } else if (!hasErrors(errors) && entry.grams != null && body.portionFraction != null) {
      food = entry.foodUid ? await tx.objectStore('foods').get(entry.foodUid) : undefined
      if (food?.standardPortionGrams == null) {
        addError(errors, 'portionFraction', 'The food has no standard portion weight.')
      } else {
        checkGramsFromFraction(errors, food.standardPortionGrams, body.portionFraction)
      }
    }
    if (hasErrors(errors)) {
      throw validationError(errors)
    }

    const before = structuredClone(entry)
    entry.date = body.date
    entry.editedAt = nowIso()
    if (entry.kind === 'Quick') {
      if (body.quick) {
        applyQuick(entry, body.quick)
      }
    } else if (entry.grams == null && body.portionFraction != null) {
      const onePortion = {
        kcal: entry.kcalPerPortion!, protein: entry.proteinPerPortion!, fat: entry.fatPerPortion!, carbs: entry.carbsPerPortion!,
      }
      applyPortionFraction(entry, onePortion, body.portionFraction)
    } else if (entry.grams != null && (body.grams != null || body.portionFraction != null)) {
      const snapshot = { kcal: entry.kcalPer100g!, protein: entry.proteinPer100g!, fat: entry.fatPer100g!, carbs: entry.carbsPer100g! }
      const grams = body.portionFraction != null ? gramsFromFraction(food!.standardPortionGrams!, body.portionFraction) : body.grams!
      applyGrams(entry, snapshot, grams, body.portionFraction)
    }
    await entries.put(entry)
    await enqueue(tx, entryKey(id), entryName(entry), before, { type: 'UpsertEntry', entry: entryState(entry) })
    return entryViewIn(tx, entry)
  })
  if (view === null) {
    return updateOlderEntry(id, body, signal)
  }
  notifyLocalWrite()
  return view
}

/**
 * Changes an entry the device does not keep (a day before the window) straight on the server; it
 * needs a connection and is not queued. The sync that follows brings the entry into the device's
 * copy when the change moved it into the window.
 */
async function updateOlderEntry(id: string, body: EntryUpdate, signal?: AbortSignal): Promise<EntryView> {
  if (!config.isOnline()) {
    throw new ApiError('server', OLDER_DAY_OFFLINE)
  }
  const view = fromServerView(await config.updateServerEntry(id, body, signal))
  notifyLocalWrite()
  return view
}

/**
 * Deletes an entry; it stays as a tombstone, and the delete waits in the outbox. An entry the device
 * does not keep (a day before the window) is deleted straight on the server, which needs a connection.
 */
export async function deleteEntry(id: string, signal?: AbortSignal): Promise<void> {
  const kept = await transact(async (tx) => {
    const entries = tx.objectStore('entries')
    const entry = await entries.get(id)
    if (!entry) {
      return false
    }
    if (entry.deletedAt) {
      throw notFound(`Entry ${id} does not exist.`)
    }
    if (await leftWindow(tx, entry)) {
      return false
    }
    const before = structuredClone(entry)
    entry.deletedAt = nowIso()
    await entries.put(entry)
    await enqueue(tx, entryKey(id), entryName(entry), before, { type: 'DeleteEntry', entryId: id })
    return true
  })
  if (!kept) {
    if (!config.isOnline()) {
      throw new ApiError('server', OLDER_DAY_OFFLINE)
    }
    await config.deleteServerEntry(id, signal)
  }
  notifyLocalWrite()
}

// ---- foods ----------------------------------------------------------------------------------

/**
 * The item 17 order: favourites first, then names that start with the query, then use count, last
 * use (newest first, never used last), name and uid.
 */
function sortFoods(foods: LocalFood[], query: string): LocalFood[] {
  const rank = (f: LocalFood): [number, number] => [f.isFavorite ? 0 : 1, f.searchName.startsWith(query) ? 0 : 1]
  return foods.sort((a, b) => {
    const [fa, sa] = rank(a)
    const [fb, sb] = rank(b)
    if (fa !== fb) return fa - fb
    if (sa !== sb) return sa - sb
    if (a.useCount !== b.useCount) return b.useCount - a.useCount
    if (a.lastUsedAt !== b.lastUsedAt) {
      if (a.lastUsedAt == null) return 1
      if (b.lastUsedAt == null) return -1
      return a.lastUsedAt < b.lastUsedAt ? 1 : -1
    }
    if (a.name !== b.name) return a.name < b.name ? -1 : 1
    return a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0
  })
}

/**
 * Food search with the order of item 17: not archived; the normalised query in the food's or its
 * manufacturer's name (an empty query lists everything); favourites first, then names that start
 * with the query, then use count, last use (newest first, never used last) and name. When the query
 * is a barcode (design: Barcodes, typing a barcode), the food with that barcode comes first.
 */
export async function searchFoods(q: string, limit = 20, _signal?: AbortSignal): Promise<FoodSearchItem[]> {
  const query = normalizeSearch(q ?? '')
  const take = Math.min(Math.max(Math.trunc(limit) || 1, 1), SEARCH_LIMIT_MAX)
  return readTx(async (tx) => {
    const makers = await tx.objectStore('manufacturers').getAll()
    const makerNames = new Map(makers.map((m) => [m.uid, m.name]))
    const makerSearch = new Map(makers.map((m) => [m.uid, m.searchName]))
    const byBarcode = sortFoods(await foodsWithBarcode(tx, queryCodes(q)), query)
    const matched = new Set(byBarcode.map((f) => f.uid))
    const foods = sortFoods((await tx.objectStore('foods').getAll()).filter((f) => !f.isArchived && !matched.has(f.uid) && (query === ''
      || f.searchName.includes(query)
      || (f.manufacturerUid != null && (makerSearch.get(f.manufacturerUid) ?? '').includes(query)))), query)
    return [...byBarcode, ...foods].slice(0, take).map((f) => toSearchItem(f, makerNames))
  })
}

/**
 * The food that is not archived with this normalised barcode, first in the item 17 order when a
 * pull brought more than one; null when there is none. Reads only the device's copy, so it works
 * offline.
 */
export async function findFoodByBarcode(code: string, _signal?: AbortSignal): Promise<FoodSearchItem | null> {
  return readTx(async (tx) => {
    const [food] = sortFoods(await foodsWithBarcode(tx, [code]), '')
    return food ? toSearchItem(food, await manufacturerNames(tx)) : null
  })
}

export async function getFood(id: string, _signal?: AbortSignal): Promise<FoodView> {
  return readTx(async (tx) => {
    const food = await tx.objectStore('foods').get(id)
    if (!food) {
      throw notFound(`Food ${id} does not exist.`)
    }
    return toFoodView(food, await manufacturerNames(tx))
  })
}

/**
 * Changes a food the way `fn` says. The shared food is queued as a whole unless only the user's
 * own favourite flag changed; a changed flag is queued apart (`SetFavorite`), so it never carries
 * the shared fields and a food change never carries the flag.
 */
async function changeFood(
  id: string, fn: (tx: WriteTx, food: LocalFood) => Promise<void> | void, sendFlag = false,
): Promise<FoodView> {
  const view = await transact(async (tx) => {
    const foods = tx.objectStore('foods')
    const food = await foods.get(id)
    if (!food) {
      throw notFound(`Food ${id} does not exist.`)
    }
    const before = structuredClone(food)
    await fn(tx, food)
    // A toggle always goes to the server, even to the value the device already shows: the device may not have seen another device's flag yet.
    const flagChanged = sendFlag || food.isFavorite !== before.isFavorite
    const sharedChanged = JSON.stringify(foodState(food)) !== JSON.stringify(foodState(before))
    const queueFood = sharedChanged || !flagChanged
    if (queueFood) {
      food.editedAt = nowIso()
    }
    await foods.put(food)
    if (queueFood) {
      await enqueue(tx, foodKey(id), food.name, before, { type: 'UpsertFood', food: foodState(food) })
    }
    if (flagChanged) {
      await enqueue(tx, favoriteKey(id), food.name, before, { type: 'SetFavorite', favorite: favoriteState(food) })
    }
    return toFoodView(food, await manufacturerNames(tx))
  })
  notifyLocalWrite()
  return view
}

/** Updates a food; entries keep their own snapshots. */
export function updateFood(id: string, input: FoodInput, _signal?: AbortSignal): Promise<FoodView> {
  return changeFood(id, async (tx, food) => {
    const errors: FieldErrors = {}
    validateFoodInput(errors, input)
    await checkManufacturer(tx, input.manufacturerId, food.manufacturerUid, errors, 'manufacturerId')
    checkPortionIds(food, input, errors, '')
    await checkBarcodeUnique(tx, input, food.uid, food.isArchived, errors, 'barcode')
    if (hasErrors(errors)) {
      throw validationError(errors)
    }
    applyFoodInput(food, input)
  })
}

export async function setFavorite(id: string, favorite: boolean, _signal?: AbortSignal): Promise<void> {
  await changeFood(id, (_tx, food) => {
    food.isFavorite = favorite
  }, true)
}

/** Archives a food: it leaves search; entries that use it stay. */
export async function archiveFood(id: string, _signal?: AbortSignal): Promise<void> {
  await changeFood(id, (_tx, food) => {
    food.isArchived = true
  })
}

// ---- manufacturers --------------------------------------------------------------------------

/** Not archived, the normalised query contained in the name; starts-with first, then name. */
export async function searchManufacturers(q: string, _signal?: AbortSignal): Promise<ManufacturerView[]> {
  const query = normalizeSearch(q ?? '')
  return readTx(async (tx) => {
    const all = (await tx.objectStore('manufacturers').getAll()).filter((m) => !m.isArchived && m.searchName.includes(query))
    all.sort((a, b) => {
      const sa = a.searchName.startsWith(query) ? 0 : 1
      const sb = b.searchName.startsWith(query) ? 0 : 1
      if (sa !== sb) return sa - sb
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    })
    return all.slice(0, MANUFACTURER_SEARCH_LIMIT).map((m) => ({ id: m.uid, name: m.name }))
  })
}

/** The manufacturer whose normalised name equals `name`'s, not archived; null when there is none. */
export async function findManufacturerByName(name: string, _signal?: AbortSignal): Promise<ManufacturerView | null> {
  const searchName = normalizeSearch(name ?? '')
  if (searchName === '') {
    return null
  }
  return readTx(async (tx) => {
    const found = (await tx.objectStore('manufacturers').index('searchName').getAll(searchName)).find((m) => !m.isArchived)
    return found ? { id: found.uid, name: found.name } : null
  })
}

/** Creates a manufacturer, or returns the one with the same normalised name (unarchived first). */
export async function createManufacturer(name: string, _signal?: AbortSignal): Promise<ManufacturerView> {
  const errors: FieldErrors = {}
  checkName(errors, 'name', name, MAX_FOOD_NAME)
  if (hasErrors(errors)) {
    throw validationError(errors)
  }
  const result = await transact(async (tx) => {
    const store = tx.objectStore('manufacturers')
    const searchName = normalizeSearch(name)
    const existing = await store.index('searchName').get(searchName)
    if (existing) {
      if (!existing.isArchived) {
        return { view: { id: existing.uid, name: existing.name }, written: false }
      }
      const before = structuredClone(existing)
      existing.isArchived = false
      existing.editedAt = nowIso()
      await store.put(existing)
      await enqueue(tx, manufacturerKey(existing.uid), existing.name, before, {
        type: 'UpsertManufacturer', manufacturer: { uid: existing.uid, name: existing.name, isArchived: false },
      })
      return { view: { id: existing.uid, name: existing.name }, written: true }
    }
    const row: LocalManufacturer = { uid: newUuid(), name: name.trim(), searchName, isArchived: false, editedAt: nowIso() }
    await store.add(row)
    await enqueue(tx, manufacturerKey(row.uid), row.name, null, {
      type: 'UpsertManufacturer', manufacturer: { uid: row.uid, name: row.name, isArchived: false },
    })
    return { view: { id: row.uid, name: row.name }, written: true }
  })
  if (result.written) {
    notifyLocalWrite()
  }
  return result.view
}

/**
 * Renames a manufacturer (design item 76). The new name applies to every food of this
 * manufacturer. The checks are the server's: the name is trimmed, required and at most 200
 * characters, and no other manufacturer may have the same normalised name (the server's unique
 * name covers archived ones too). The change is queued as `UpsertManufacturer` with the same uid;
 * an unchanged name writes nothing.
 */
export async function renameManufacturer(id: string, name: string, _signal?: AbortSignal): Promise<ManufacturerView> {
  const errors: FieldErrors = {}
  checkName(errors, 'name', name, MAX_FOOD_NAME)
  if (hasErrors(errors)) {
    throw validationError(errors)
  }
  const trimmed = name.trim()
  const result = await transact(async (tx) => {
    const store = tx.objectStore('manufacturers')
    const row = await store.get(id)
    if (!row) {
      throw notFound(`Manufacturer ${id} does not exist.`)
    }
    if (row.name === trimmed) {
      return { view: { id: row.uid, name: row.name }, written: false }
    }
    const searchName = normalizeSearch(trimmed)
    const sameName = (await store.index('searchName').getAll(searchName)).some((m) => m.uid !== id)
    if (sameName) {
      throw validationError({ name: [MANUFACTURER_NAME_TAKEN] })
    }
    const before = structuredClone(row)
    row.name = trimmed
    row.searchName = searchName
    row.editedAt = nowIso()
    await store.put(row)
    await enqueue(tx, manufacturerKey(row.uid), row.name, before, {
      type: 'UpsertManufacturer', manufacturer: { uid: row.uid, name: row.name, isArchived: row.isArchived },
    })
    return { view: { id: row.uid, name: row.name }, written: true }
  })
  if (result.written) {
    notifyLocalWrite()
  }
  return result.view
}

/** A manufacturer from the device's copy (archived ones too); null when there is none. */
export async function getManufacturer(id: string, _signal?: AbortSignal): Promise<ManufacturerView | null> {
  return readTx(async (tx) => {
    const row = await tx.objectStore('manufacturers').get(id)
    return row ? { id: row.uid, name: row.name } : null
  })
}

/** The server's message for a manufacturer name another one already has. */
export const MANUFACTURER_NAME_TAKEN = 'A manufacturer with this name already exists.'

// ---- outbox ---------------------------------------------------------------------------------

/** The outbox in the order the changes were made. */
export function listOutbox(): Promise<OutboxRecord[]> {
  return readTx((tx) => tx.objectStore('outbox').getAll())
}
