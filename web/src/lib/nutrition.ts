// Pure nutrition arithmetic runs through the shared AK0/0.21 WebAssembly core (calcalc_core.ak0),
// executing the exact same decimal96 rules as the .NET server without float64 rounding drift.
import type { FoodSearchItem, NutritionValues } from '@/api/types'
import { Kernel } from '@/core'
import { locale } from '@/locale'

/** Rounds to 1 decimal place, halves away from zero (AK0 decimal96). */
export function round(value: number): number {
  if (!Number.isFinite(value)) return value
  return Kernel.roundNutrition(value)
}

type FoodValues = Pick<FoodSearchItem, 'basis' | 'kcal' | 'protein' | 'fat' | 'carbs' | 'standardPortionGrams'>

function nutritionOf(values: NutritionValues): NutritionValues {
  return { kcal: values.kcal, protein: values.protein, fat: values.fat, carbs: values.carbs }
}

/** Per-100 g values of a food (rounding step 1). Throws for a per-portion food without a portion weight. */
export function per100g(food: FoodValues): NutritionValues {
  if (food.basis === 'Per100g') {
    return {
      kcal: Kernel.roundNutrition(food.kcal),
      protein: Kernel.roundNutrition(food.protein),
      fat: Kernel.roundNutrition(food.fat),
      carbs: Kernel.roundNutrition(food.carbs),
    }
  }
  const portion = food.standardPortionGrams
  if (portion == null || portion <= 0) {
    throw new Error('A per-portion food needs a standard portion weight.')
  }
  return Kernel.per100g(nutritionOf(food), true, true, portion)
}

/**
 * Totals of a portion-only food (per portion, no weight) for a fraction of one portion. One
 * rounding point: each value times the fraction, rounded to 1 decimal (same as Nutrition.ForPortionFraction).
 * The fraction is used as typed, not rounded; only the totals are rounded.
 */
export function forPortionFraction(food: FoodValues, fraction: number): NutritionValues {
  return Kernel.forPortionFraction(nutritionOf(food), fraction)
}

/**
 * Totals of a fraction of one portion, for any per-portion food: a food with a weight goes
 * through grams first (rounding steps 1 to 3 of design item 14); a portion-only food uses
 * forPortionFraction (one rounding point). A per-100 g food is not a portion amount.
 */
export function forPortionAmount(food: FoodValues, fraction: number): NutritionValues {
  if (Kernel.isPortionOnly(food.basis === 'PerPortion', food.standardPortionGrams != null)) {
    return forPortionFraction(food, fraction)
  }
  return forFood(food, gramsFromFraction(food.standardPortionGrams!, fraction))
}

/** Grams from a fraction of the standard portion (rounding step 2). */
export function gramsFromFraction(standardPortionGrams: number, fraction: number): number {
  return Kernel.gramsFromFraction(standardPortionGrams, fraction)
}

/** Entry totals from a per-100 g snapshot and grams (rounding step 3). */
export function forEntry(snapshotPer100g: NutritionValues, grams: number): NutritionValues {
  return Kernel.forEntry(nutritionOf(snapshotPer100g), grams)
}

/** Totals of a food for an amount in grams: per-100 g snapshot first, then the entry totals. */
export function forFood(food: FoodValues, grams: number): NutritionValues {
  return forEntry(per100g(food), grams)
}

/** Preview for an edited entry: the stored totals scaled by new grams / stored grams. */
export function scaleTotals(stored: NutritionValues, storedGrams: number, newGrams: number): NutritionValues {
  return Kernel.scaleNutritionTotals(nutritionOf(stored), storedGrams, newGrams)
}

/** Formats a fraction with up to 3 decimals, without trailing zeros (0.25 stays 0.25). */
export function formatFraction(value: number): string {
  const text = String(Number(value.toFixed(3)))
  return locale.value === 'ru' ? text.replace('.', ',') : text
}

/** An amount in portions as text: "1 portion", "1/2 portion", "1 1/2 portion", "2.5 portions". */
export function portionLabel(fraction: number): string {
  if (fraction === 0.5) {
    return '1/2 portion'
  }
  if (fraction === 1.5) {
    return '1 1/2 portion'
  }
  return `${formatFraction(fraction)} ${fraction === 1 ? 'portion' : 'portions'}`
}

/** Formats a value with at most 1 decimal, without a trailing ".0". */
export function formatAmount(value: number): string {
  const r = round(value)
  const text = Number.isInteger(r) ? String(r) : r.toFixed(1)
  return locale.value === 'ru' ? text.replace('.', ',') : text
}

/** Localizes an imported input value without rounding away source precision. */
export function formatInputNumber(value: number): string {
  const text = String(value)
  return locale.value === 'ru' ? text.replace('.', ',') : text
}

/** Parses user input with either decimal separator; blank is null and invalid text is NaN. */
export function parseNumber(text: string | number | null | undefined): number | null {
  if (text == null) {
    return null
  }
  const trimmed = String(text).trim().replace(',', '.')
  if (trimmed === '') {
    return null
  }
  return /^-?\d+(\.\d+)?$|^-?\.\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN
}
