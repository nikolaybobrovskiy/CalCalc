// The same arithmetic as Nutrition.cs, for the live preview in the amount panel. The server
// stays the source of the stored values; the preview is not stored, so a difference of 0.1
// would be acceptable.
//
// Values are handled as whole tenths (integers) so that the three rounding steps match the
// server's decimal arithmetic: (1) per-100 g snapshot, (2) grams from a fraction, (3) entry
// totals from the rounded snapshot and grams. Each step rounds to 1 decimal, halves away
// from zero.
import type { FoodSearchItem, NutritionValues } from '@/api/types'
import { locale } from '@/locale'

/**
 * Rounds to a whole number, halves away from zero. The value is first cut to 6 decimals so
 * that binary noise (12.35 × 10 = 123.49999999999999) does not move a half downwards.
 */
function roundHalfAway(x: number): number {
  const cleaned = Number(Math.abs(x).toFixed(6))
  return Math.sign(x) * Math.round(cleaned)
}

/** A value with at most 1 decimal as whole tenths. */
function tenths(value: number): number {
  return roundHalfAway(value * 10)
}

/** Rounds to 1 decimal place, halves away from zero. */
export function round(value: number): number {
  return tenths(value) / 10
}

type FoodValues = Pick<FoodSearchItem, 'basis' | 'kcal' | 'protein' | 'fat' | 'carbs' | 'standardPortionGrams'>

function mapValues(values: NutritionValues, fn: (v: number) => number): NutritionValues {
  return { kcal: fn(values.kcal), protein: fn(values.protein), fat: fn(values.fat), carbs: fn(values.carbs) }
}

/** Per-100 g values of a food (rounding step 1). Throws for a per-portion food without a portion weight. */
export function per100g(food: FoodValues): NutritionValues {
  if (food.basis === 'Per100g') {
    return mapValues(food, round)
  }
  const portion = food.standardPortionGrams
  if (portion == null || portion <= 0) {
    throw new Error('A per-portion food needs a standard portion weight.')
  }
  const portionTenths = tenths(portion)
  return mapValues(food, (v) => roundHalfAway((tenths(v) * 1000) / portionTenths) / 10)
}

/**
 * Totals of a portion-only food (per portion, no weight) for a fraction of one portion. One
 * rounding point: each value times the fraction, rounded to 1 decimal (same as Nutrition.ForPortionFraction).
 * The fraction is used as typed, not rounded; only the totals are rounded.
 */
export function forPortionFraction(food: FoodValues, fraction: number): NutritionValues {
  return mapValues(food, (v) => round(v * fraction))
}

/**
 * Totals of a fraction of one portion, for any per-portion food: a food with a weight goes
 * through grams first (rounding steps 1 to 3 of design item 14); a portion-only food uses
 * forPortionFraction (one rounding point). A per-100 g food is not a portion amount.
 */
export function forPortionAmount(food: FoodValues, fraction: number): NutritionValues {
  if (food.standardPortionGrams == null) {
    return forPortionFraction(food, fraction)
  }
  return forFood(food, gramsFromFraction(food.standardPortionGrams, fraction))
}

/** Grams from a fraction of the standard portion (rounding step 2). */
export function gramsFromFraction(standardPortionGrams: number, fraction: number): number {
  return roundHalfAway(fraction * tenths(standardPortionGrams)) / 10
}

/** Entry totals from a per-100 g snapshot and grams (rounding step 3). */
export function forEntry(snapshotPer100g: NutritionValues, grams: number): NutritionValues {
  const gramsTenths = tenths(grams)
  return mapValues(snapshotPer100g, (v) => roundHalfAway((tenths(v) * gramsTenths) / 1000) / 10)
}

/** Totals of a food for an amount in grams: per-100 g snapshot first, then the entry totals. */
export function forFood(food: FoodValues, grams: number): NutritionValues {
  return forEntry(per100g(food), grams)
}

/** Preview for an edited entry: the stored totals scaled by new grams / stored grams. */
export function scaleTotals(stored: NutritionValues, storedGrams: number, newGrams: number): NutritionValues {
  if (storedGrams <= 0) {
    return { ...stored }
  }
  return mapValues(stored, (v) => round((v * newGrams) / storedGrams))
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
