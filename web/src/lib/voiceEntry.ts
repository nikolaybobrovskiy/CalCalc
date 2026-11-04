// Voice entry rows (design item 77): the server's answer resolved against the foods on this device,
// in the add form's shape (a food and an AmountValue), and the checks the add form uses before a save.
import type { AmountValue } from '@/components/AmountPanel.vue'
import type { EntryTextView, FoodSearchItem, NutritionValues } from '@/api/types'
import { getFood } from '@/data/repo'
import { forFood, forPortionAmount, formatAmount, gramsFromFraction, parseNumber } from '@/lib/nutrition'
import { newUuid } from '@/lib/uuid'

/** One row of the voice entry list: a food with an amount, or a spoken name that matched no food. */
export interface VoiceRow {
  /** The entry id this row is saved under; the same id on every retry. */
  id: string
  spokenName: string
  /** Null when the food is not among the user's foods: the row is shown, never saved. */
  food: FoodSearchItem | null
  amount: AmountValue
  /** The amount was said in millilitres and is counted as grams. */
  mlAsGrams: boolean
}

/** The add form's starting amount for a food: one portion for a per-portion food, empty otherwise. */
export function defaultAmount(food: FoodSearchItem): AmountValue {
  return { gramsText: '', fraction: food.basis === 'PerPortion' ? 1 : null }
}

/**
 * The rows for an answer. Each matched food is looked up in this device's store by uid; a food
 * that is missing there or archived becomes a not-found row. The amount is kept only when the
 * device's food still has the server's basis. Matched rows come first, then the not-found names.
 */
export async function voiceRows(view: EntryTextView, find: (id: string) => Promise<FoodSearchItem & { isArchived?: boolean }> = getFood): Promise<VoiceRow[]> {
  const rows: VoiceRow[] = []
  const missing: string[] = []
  for (const item of view.items) {
    let food: (FoodSearchItem & { isArchived?: boolean }) | null = null
    try {
      food = await find(item.foodUid)
    } catch {
      food = null
    }
    if (!food || food.isArchived) {
      missing.push(item.spokenName)
      continue
    }
    let amount: AmountValue = { gramsText: '', fraction: null }
    if (food.basis === item.basis) {
      if (food.basis === 'PerPortion') {
        amount = { gramsText: '', fraction: item.portionFraction }
      } else if (item.portionFraction != null && food.standardPortionGrams != null && food.standardPortionGrams > 0) {
        amount = { gramsText: formatAmount(gramsFromFraction(food.standardPortionGrams, item.portionFraction)), fraction: item.portionFraction }
      } else if (item.grams != null) {
        amount = { gramsText: formatAmount(item.grams), fraction: null }
      }
    }
    rows.push({ id: newUuid(), spokenName: item.spokenName, food: searchItem(food), amount, mlAsGrams: item.mlAsGrams })
  }
  for (const spokenName of [...missing, ...view.notFound]) {
    rows.push({ id: newUuid(), spokenName, food: null, amount: { gramsText: '', fraction: null }, mlAsGrams: false })
  }
  return rows
}

function searchItem(food: FoodSearchItem): FoodSearchItem {
  return {
    id: food.id,
    name: food.name,
    manufacturerId: food.manufacturerId,
    manufacturerName: food.manufacturerName,
    isFavorite: food.isFavorite,
    basis: food.basis,
    kcal: food.kcal,
    protein: food.protein,
    fat: food.fat,
    carbs: food.carbs,
    standardPortionGrams: food.standardPortionGrams,
    portions: food.portions,
    barcode: food.barcode ?? null,
  }
}

/** The entry amount limits of design item 16a, as the server and the device's store check them. */
export const MAX_GRAMS = 5000
export const MAX_PORTION_FRACTION = 10

function gramsFit(grams: number): boolean {
  return Number.isFinite(grams) && grams > 0 && grams <= MAX_GRAMS && Math.abs(grams * 10 - Math.round(grams * 10)) < 1e-6
}

function fractionFits(food: FoodSearchItem, fraction: number): boolean {
  if (!Number.isFinite(fraction) || fraction <= 0 || fraction > MAX_PORTION_FRACTION) {
    return false
  }
  // With a weight, the grams the fraction stands for must fit too.
  const weight = food.standardPortionGrams
  return weight == null || weight <= 0 || gramsFit(gramsFromFraction(weight, fraction))
}

/**
 * The amount to save, by the add form's rules and the entry limits: a per-portion food takes a
 * fraction; a per-100 g food takes the fraction (with a standard portion) or grams. Grams are
 * more than 0, at most 5000 with one decimal; a fraction is more than 0 and at most 10, and its
 * grams fit too. Null when the amount can't be saved.
 */
export function rowAmount(food: FoodSearchItem, amount: AmountValue): { grams: number | null; portionFraction: number | null } | null {
  const fraction = amount.fraction
  if (food.basis === 'PerPortion') {
    return fraction != null && fractionFits(food, fraction) ? { grams: null, portionFraction: fraction } : null
  }
  if (fraction != null && food.standardPortionGrams != null && food.standardPortionGrams > 0) {
    return fractionFits(food, fraction) ? { grams: null, portionFraction: fraction } : null
  }
  const grams = parseNumber(amount.gramsText)
  return grams != null && gramsFit(grams) ? { grams, portionFraction: null } : null
}

/** The hint under a row whose amount can't be saved; null for a valid amount. */
export function rowAmountHint(food: FoodSearchItem, amount: AmountValue): string | null {
  if (rowAmount(food, amount) != null) {
    return null
  }
  return food.basis === 'PerPortion' || (amount.fraction != null && (food.standardPortionGrams ?? 0) > 0)
    ? `Enter portions, more than 0 and at most ${MAX_PORTION_FRACTION}.`
    : `Enter grams, more than 0 and at most ${MAX_GRAMS}, with at most one decimal.`
}

/** The totals shown on a row, as the amount panel computes its preview; null without a valid amount. */
export function rowTotals(food: FoodSearchItem, amount: AmountValue): NutritionValues | null {
  const value = rowAmount(food, amount)
  if (!value) {
    return null
  }
  try {
    if (food.basis === 'PerPortion') {
      return forPortionAmount(food, value.portionFraction!)
    }
    const grams = value.portionFraction != null ? gramsFromFraction(food.standardPortionGrams!, value.portionFraction) : value.grams!
    return forFood(food, grams)
  } catch {
    return null
  }
}
