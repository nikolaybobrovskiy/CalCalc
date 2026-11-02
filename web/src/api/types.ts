// TypeScript mirrors of the server DTOs (design: wire conventions, items 16, 19, 20, 22, 23).
// JSON is camelCase, enums are strings, dates are yyyy-MM-dd, optional fields are null.

export type NutritionBasis = 'Per100g' | 'PerPortion'
export type FoodSource = 'Manual' | 'Label' | 'Estimate'

export interface NutritionValues {
  kcal: number
  protein: number
  fat: number
  carbs: number
}

export interface PortionDto {
  id: number | null
  name: string | null
  grams: number | null
}

export interface FoodSearchItem {
  id: number
  name: string
  manufacturerId: number | null
  manufacturerName: string | null
  isFavorite: boolean
  basis: NutritionBasis
  kcal: number
  protein: number
  fat: number
  carbs: number
  standardPortionGrams: number | null
  portions: PortionDto[]
}

export interface FoodView extends FoodSearchItem {
  source: FoodSource
  isArchived: boolean
}

/** Food create and update body. Values may be null so the server reports a missing value as a field error. */
export interface FoodInput {
  name: string | null
  manufacturerId: number | null
  basis: NutritionBasis | null
  kcal: number | null
  protein: number | null
  fat: number | null
  carbs: number | null
  standardPortionGrams: number | null
  isFavorite: boolean
  source: FoodSource | null
  portions: PortionDto[]
}

export interface ManufacturerView {
  id: number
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
  foodId: number | null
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
  /** Null for a quick entry. */
  foodId: number | null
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

export interface DayView {
  date: string
  totals: NutritionValues
  entries: EntryView[]
}

export interface HealthView {
  status: string
  apiVersion: number
  database: 'ok' | 'error'
}
