// The food form's editable state (text as typed) and its conversion to a FoodInput body.
import type { FoodInput, FoodSource, FoodView, ManufacturerView, NutritionBasis, OpenFoodFactsLookup } from '@/api/types'
import { formatAmount, formatInputNumber, parseNumber } from './nutrition'

export interface PortionDraft {
  id: string | null
  name: string
  gramsText: string
}

export interface FoodDraft {
  name: string
  manufacturer: ManufacturerView | null
  basis: NutritionBasis
  kcal: string
  protein: string
  fat: string
  carbs: string
  standardPortionGrams: string
  isFavorite: boolean
  source: FoodSource
  portions: PortionDraft[]
  /** The barcode as typed or scanned; empty for none. */
  barcode: string
  /** Log mode only: grams eaten (a per-100 g food, or a per-portion food with a weight, typed as grams). */
  amountGrams: string
  /** Log mode only: the amount as a fraction of the portion, for a per-portion food with no weight. Default 1. */
  amountFraction: number | null
  /** Log mode only: "Standard portion" checkbox; the amount is then one standard portion and not editable. */
  standardPortion: boolean
}

export function emptyDraft(name = ''): FoodDraft {
  return {
    name,
    manufacturer: null,
    basis: 'Per100g',
    kcal: '',
    protein: '',
    fat: '',
    carbs: '',
    standardPortionGrams: '',
    isFavorite: false,
    source: 'Manual',
    portions: [],
    barcode: '',
    amountGrams: '',
    amountFraction: 1,
    standardPortion: false,
  }
}

function text(value: number | null): string {
  return value == null ? '' : formatAmount(value)
}

export function draftFromFood(food: FoodView, manufacturer: ManufacturerView | null): FoodDraft {
  return {
    name: food.name,
    manufacturer,
    basis: food.basis,
    kcal: text(food.kcal),
    protein: text(food.protein),
    fat: text(food.fat),
    carbs: text(food.carbs),
    standardPortionGrams: text(food.standardPortionGrams),
    isFavorite: food.isFavorite,
    source: food.source,
    portions: food.portions.map((p) => ({ id: p.id, name: p.name ?? '', gramsText: text(p.grams) })),
    barcode: food.barcode ?? '',
    amountGrams: '',
    amountFraction: 1,
    standardPortion: false,
  }
}

/**
 * Builds the request body. Empty fields become null (the server reports them as required);
 * text that is not a number is reported here, keyed like the server's field errors.
 */
export function draftToInput(draft: FoodDraft): { input: FoodInput; errors: Record<string, string[]> } {
  const errors: Record<string, string[]> = {}
  const number = (key: string, value: string): number | null => {
    const parsed = parseNumber(value)
    if (parsed != null && Number.isNaN(parsed)) {
      errors[key] = ['Enter a number.']
      return null
    }
    return parsed
  }

  const input: FoodInput = {
    name: draft.name.trim() === '' ? null : draft.name.trim(),
    manufacturerId: draft.manufacturer?.id ?? null,
    basis: draft.basis,
    kcal: number('kcal', draft.kcal),
    protein: number('protein', draft.protein),
    fat: number('fat', draft.fat),
    carbs: number('carbs', draft.carbs),
    standardPortionGrams: number('standardPortionGrams', draft.standardPortionGrams),
    isFavorite: draft.isFavorite,
    source: draft.source,
    portions: draft.portions.map((p, i) => ({
      id: p.id,
      name: p.name.trim() === '' ? null : p.name.trim(),
      grams: number(`portions[${i}].grams`, p.gramsText),
    })),
    barcode: draft.barcode.trim() === '' ? null : draft.barcode.trim(),
  }
  return { input, errors }
}

/** The value as Open Food Facts gave it (already rounded to 1 decimal by the server). */
function offText(value: number | null): string {
  return value == null ? '' : formatInputNumber(value)
}

/**
 * The new-food form filled from an Open Food Facts product (`source = OpenFoodFacts`, per 100 g,
 * with the barcode). The manufacturer is the device's one with the brand's name; a brand with no
 * match is left to the picker's "Create '<brand>'" option (see the add screen).
 */
export function draftFromOpenFoodFacts(lookup: OpenFoodFactsLookup, manufacturer: ManufacturerView | null): FoodDraft {
  const p = lookup.proposal
  return {
    ...emptyDraft(p.name?.trim() ?? ''),
    manufacturer,
    basis: 'Per100g',
    kcal: offText(p.kcal),
    protein: offText(p.protein),
    fat: offText(p.fat),
    carbs: offText(p.carbs),
    source: 'OpenFoodFacts',
    barcode: lookup.barcode,
  }
}

/**
 * Whether the create-and-log amount is a fraction of one portion: every per-portion food, with
 * or without a weight. A ticked "Standard portion" box on a per-100 g food with a weight sends
 * that weight in grams instead (see amountGramsFor).
 */
export function isPortionAmount(draft: FoodDraft): boolean {
  return draft.basis === 'PerPortion'
}

/**
 * The fraction sent for a portion amount: 1 when "Standard portion" is ticked, otherwise as
 * entered. Null when the amount is typed in grams, or when the fraction is blank or not positive
 * (the caller then reports it; a blank fraction is never turned into 1).
 */
export function portionAmount(draft: FoodDraft): number | null {
  if (!isPortionAmount(draft)) {
    return null
  }
  const fraction = draft.standardPortion ? 1 : draft.amountFraction
  return fraction != null && Number.isFinite(fraction) && fraction > 0 ? fraction : null
}

/**
 * The grams sent for a grams amount: the portion weight when "Standard portion" is ticked on a
 * food with a weight (one standard portion), otherwise the typed amount.
 */
export function amountGramsFor(draft: FoodDraft): number | null {
  if (draft.standardPortion) {
    const weight = parseNumber(draft.standardPortionGrams)
    return weight != null && Number.isFinite(weight) && weight > 0 ? weight : null
  }
  return parseNumber(draft.amountGrams)
}

/** Keeps the errors under `prefix` (for example `newFood.`) with the prefix removed. */
export function errorsUnder(errors: Record<string, string[]>, prefix: string): Record<string, string[]> {
  const result: Record<string, string[]> = {}
  for (const [key, messages] of Object.entries(errors)) {
    if (key.startsWith(prefix)) {
      result[key.slice(prefix.length)] = messages
    }
  }
  return result
}
