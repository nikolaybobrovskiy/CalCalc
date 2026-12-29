// The shapes the screens work with, and TypeScript mirrors of the server's day and sync DTOs
// (design: wire conventions, items 16, 19, 20, 22, 23, Offline sync). JSON is camelCase, enums are
// strings, dates are yyyy-MM-dd, optional fields are null.
//
// The screens read and write the device's own copy (src/data). There, foods, manufacturers and
// portions are known by their client GUID (`Uid` on the server), so every `id` of those below is
// that GUID as text. Entry ids are client GUIDs as before.

export type NutritionBasis = 'Per100g' | 'PerPortion'
export type FoodSource = 'Manual' | 'Label' | 'Estimate' | 'OpenFoodFacts'

export interface NutritionValues {
  kcal: number
  protein: number
  fat: number
  carbs: number
}

export interface PortionDto {
  /** The portion's uid; null for a portion added in the form. */
  id: string | null
  name: string | null
  grams: number | null
}

export interface FoodSearchItem {
  /** The food's uid. */
  id: string
  name: string
  manufacturerId: string | null
  manufacturerName: string | null
  isFavorite: boolean
  basis: NutritionBasis
  kcal: number
  protein: number
  fat: number
  carbs: number
  standardPortionGrams: number | null
  portions: PortionDto[]
  /** The product barcode in its stored form (8 or 13 digits); null or missing when none. */
  barcode?: string | null
}

export interface FoodView extends FoodSearchItem {
  source: FoodSource
  isArchived: boolean
}

/** Food create and update values. Values may be null so a missing value is reported as a field error. */
export interface FoodInput {
  name: string | null
  manufacturerId: string | null
  basis: NutritionBasis | null
  kcal: number | null
  protein: number | null
  fat: number | null
  carbs: number | null
  standardPortionGrams: number | null
  /** The signed-in user's own favourite flag (see `SetFavorite`); the shared food keeps no flag. */
  isFavorite: boolean
  source: FoodSource | null
  portions: PortionDto[]
  /** The barcode as typed; empty or null for none. A missing field is read as null. */
  barcode?: string | null
}

export interface ManufacturerView {
  /** The manufacturer's uid. */
  id: string
  name: string
}

export interface ManufacturerInput {
  name: string
}

/** Values of a quick entry. Empty protein, fat and carbs mean 0. */
export interface QuickInput {
  kcal: number | null
  protein: number | null
  fat: number | null
  carbs: number | null
  note: string | null
}

/**
 * Exactly one of foodId / newFood / quick. A food takes exactly one of grams / portionFraction;
 * a quick entry takes neither.
 */
export interface EntryCreate {
  id: string
  date: string
  foodId: string | null
  newFood: FoodInput | null
  grams: number | null
  portionFraction: number | null
  quick?: QuickInput | null
}

/** At most one of grams / portionFraction; with neither, the amount stays unchanged. A quick entry sends `quick`. */
export interface EntryUpdate {
  date: string
  grams: number | null
  portionFraction: number | null
  quick?: QuickInput | null
}

export interface EntryView {
  id: string
  date: string
  /** `Quick` for an entry typed in without a food. Missing in entries cached by an older app version (a food entry). */
  kind?: 'Food' | 'Quick'
  /** The food's uid; null for a quick entry. */
  foodId: string | null
  /** The food name; for a quick entry its note, or "Quick entry". */
  foodName: string
  /** The note of a quick entry; null for a food entry or when empty. */
  note?: string | null
  manufacturerName: string | null
  /** Null for a portion-only food (no weight known); the amount is then `portionFraction` portions. */
  grams: number | null
  portionFraction: number | null
  kcal: number
  protein: number
  fat: number
  carbs: number
  /** One portion's values as stored with a portion-only entry; null for other entries. */
  kcalPerPortion: number | null
  proteinPerPortion: number | null
  fatPerPortion: number | null
  carbsPerPortion: number | null
  /** The per-100 g values stored with the entry (the snapshot its totals came from); null for a portion-only entry. */
  kcalPer100g: number | null
  proteinPer100g: number | null
  fatPer100g: number | null
  carbsPer100g: number | null
}

export interface WeekdayKcal {
  monday: number
  tuesday: number
  wednesday: number
  thursday: number
  friday: number
  saturday: number
  sunday: number
}

export interface CalorieGoal {
  days: WeekdayKcal
  weeklyKcal: number
  startDate: string
}

export interface GoalBalance {
  weeklyKcal: number
  dayKcal: number
  startDate: string
  daysElapsed: number
  plannedKcal: number
  actualKcal: number
  deltaKcal: number
}

export interface DayView {
  calorieGoal?: GoalBalance | null
  date: string
  totals: NutritionValues
  entries: EntryView[]
}

export interface HealthView {
  status: string
  apiVersion: number
  database: 'ok' | 'error'
  /** The Hermes settings are complete, so the camera button shows. */
  recognitionEnabled: boolean
  /** The Open Food Facts lookup by barcode is on. */
  openFoodFactsEnabled?: boolean
  /** The Hermes settings and the MCP token are set, so voice entry can work (design item 77). */
  voiceEntryEnabled?: boolean
}

// ---- voice entry (design item 77) -------------------------------------------------------------

/** Body of `POST /api/recognitions/entry-text`: the spoken (and possibly edited) text and the viewed day. */
export interface EntryTextRequest {
  text: string
  date: string
}

/**
 * One item the server matched to an existing food, in the add form's shape. A per-portion food has
 * `portionFraction`; a per-100 g food has `grams`, and also `portionFraction` when the amount was
 * said in portions. Both are null when the amount could not be used.
 */
export interface EntryTextItem {
  spokenName: string
  foodUid: string
  name: string
  manufacturerName: string | null
  basis: NutritionBasis
  standardPortionGrams: number | null
  grams: number | null
  portionFraction: number | null
  /** The amount was said in millilitres and is counted as grams one to one. */
  mlAsGrams: boolean
  totals: NutritionValues | null
}

/** `POST /api/recognitions/entry-text`. Nothing is written on the server. */
export interface EntryTextView {
  correlationId: string
  items: EntryTextItem[]
  /** The spoken names of the foods that are not among the user's foods. */
  notFound: string[]
}

// ---- Open Food Facts lookup (design: Barcodes) ------------------------------------------------

/** The proposal for the create form; basis is always per 100 g, any other field may be null. */
export interface OpenFoodFactsProposal {
  name: string | null
  manufacturer: string | null
  basis: NutritionBasis
  kcal: number | null
  protein: number | null
  fat: number | null
  carbs: number | null
}

/** `GET /api/barcodes/{barcode}/openfoodfacts` found the product. */
export interface OpenFoodFactsLookup {
  /** The normalised requested code. */
  barcode: string
  proposal: OpenFoodFactsProposal
  /** The proposal fields that are null: `name`, `manufacturer`, `kcal`, `protein`, `fat`, `carbs`. */
  missing: string[]
  /** The kcal value was worked out from kJ. */
  kcalFromKj: boolean
  /** `grams`: the values are per 100 g; `volume` or `unknown`: the values are left out. */
  unit: 'grams' | 'volume' | 'unknown'
}

// ---- label recognition (design items 50, 54) ------------------------------------------------

/** What Hermes read from a label. For `unreadable` the server answers 422 instead. */
export interface RecognitionProposal {
  kind: 'label' | 'unreadable'
  name: string | null
  basis: NutritionBasis | null
  kcal: number | null
  protein: number | null
  fat: number | null
  carbs: number | null
  portionGrams: number | null
  manufacturer: string | null
  composition: string | null
  reason: string | null
}

/**
 * `POST /api/recognitions`. The server's `manufacturerId` and `candidates` use its integer keys,
 * which the device does not know (foods are known here by uid), so the app uses only `proposal`
 * and finds the matches on the device with the same rules (src/lib/recognition.ts). The other
 * fields stay for curl and tests.
 */
export interface RecognitionView {
  correlationId: string
  proposal: RecognitionProposal
  manufacturerId: number | null
  candidates: unknown[]
}

/** Body of `POST /api/recognitions/by-name` (design item 75): the food as the user typed it. */
export interface EstimateRequest {
  name: string
  manufacturer: string | null
  composition: string | null
}

/** `POST /api/recognitions/by-name`: Hermes's estimate in the label proposal shape. */
export interface EstimateView {
  correlationId: string
  proposal: RecognitionProposal
}

/** Values are for the amounts eaten, not per 100 g. Only the editable totals go into a quick entry. */
export interface QuickMealEstimate {
  correlationId: string
  items: (NutritionValues & { name: string; grams: number })[]
  assumptions: string
  totals: NutritionValues
}

// ---- server bodies ---------------------------------------------------------------------------

/** An entry as `GET /api/days/{date}` returns it: the food by its integer id and by its uid. */
export interface ServerEntryView extends Omit<EntryView, 'foodId'> {
  foodId: number | null
  foodUid: string | null
}

export interface ServerDayView {
  calorieGoal?: GoalBalance | null
  date: string
  totals: NutritionValues
  entries: ServerEntryView[]
}

// ---- sync (design: Offline sync) -------------------------------------------------------------

export interface ManufacturerSync {
  uid: string
  name: string
  isArchived: boolean
  editedAt: string
}

export interface PortionSync {
  uid: string
  name: string
  grams: number
}

export interface FoodSync {
  uid: string
  name: string
  manufacturerUid: string | null
  isFavorite: boolean
  basis: NutritionBasis
  kcal: number
  protein: number
  fat: number
  carbs: number
  standardPortionGrams: number | null
  source: FoodSource
  useCount: number
  lastUsedAt: string | null
  isArchived: boolean
  editedAt: string
  portions: PortionSync[]
  /** Missing in rows stored by an older app version: read as null. */
  barcode?: string | null
}

export type EntryKind = 'Food' | 'Quick'

/** An entry with its own values and snapshot; `foodName` of a quick entry is its note or "Quick entry". */
export interface EntrySync {
  id: string
  date: string
  kind: EntryKind
  foodUid: string | null
  foodName: string
  note: string | null
  grams: number | null
  portionFraction: number | null
  kcal: number
  protein: number
  fat: number
  carbs: number
  kcalPerPortion: number | null
  proteinPerPortion: number | null
  fatPerPortion: number | null
  carbsPerPortion: number | null
  kcalPer100g: number | null
  proteinPer100g: number | null
  fatPer100g: number | null
  carbsPer100g: number | null
  loggedAt: string
  editedAt: string
}

export interface SyncPullView {
  /** Present on the final page, even if the cursor did not change. */
  goal?: CalorieGoal | null
  kcalBeforeWindow?: number
  cursor: number
  hasMore: boolean
  reset: boolean
  manufacturers: ManufacturerSync[]
  foods: FoodSync[]
  entries: EntrySync[]
  deletedEntries: { id: string; deletedAt: string }[]
  entriesOutsideWindow: string[]
}

export type SyncOpType = 'UpsertManufacturer' | 'UpsertFood' | 'UpsertEntry' | 'DeleteEntry' | 'SetFavorite'

export interface ManufacturerState {
  uid: string
  name: string
  isArchived: boolean
}

/** The whole food after a change, portions included. */
export interface FoodState {
  uid: string
  name: string
  manufacturerUid: string | null
  basis: NutritionBasis
  kcal: number
  protein: number
  fat: number
  carbs: number
  standardPortionGrams: number | null
  isArchived: boolean
  source: FoodSource
  portions: PortionSync[]
  barcode: string | null
}

/** The whole entry after a change: a food entry with its snapshot, or a quick entry with `quick`. */
export interface EntryState {
  id: string
  date: string
  kind: EntryKind
  foodUid: string | null
  foodName: string | null
  grams: number | null
  portionFraction: number | null
  kcalPer100g: number | null
  proteinPer100g: number | null
  fatPer100g: number | null
  carbsPer100g: number | null
  kcalPerPortion: number | null
  proteinPerPortion: number | null
  fatPerPortion: number | null
  carbsPerPortion: number | null
  quick: QuickInput | null
}

/** One change made on the device; the payload that matches `type` is set and the others are null. */
export interface PushOp {
  opId: string
  type: SyncOpType
  /** Device time of the change, ISO 8601 with `Z`. */
  editedAt: string
  manufacturer: ManufacturerState | null
  food: FoodState | null
  entry: EntryState | null
  entryId: string | null
  /** For `SetFavorite`: the signed-in user's own flag of a shared food. Missing in ops stored by an older app version. */
  favorite?: FavoriteState | null
}

/** A favourite change: the user's own flag for the food with this uid; the food itself is not touched. */
export interface FavoriteState {
  foodUid: string
  isFavorite: boolean
}

export type PushStatus = 'Applied' | 'Superseded' | 'Deleted' | 'Rejected' | 'Merged'

export interface PushResult {
  opId: string | null
  status: PushStatus
  errors: Record<string, string[]> | null
  mergedInto: string | null
}

export interface SyncPushView {
  results: PushResult[]
}
