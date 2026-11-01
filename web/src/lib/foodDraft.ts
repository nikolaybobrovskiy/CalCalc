// The food form's editable state (text as typed) and its conversion to a FoodInput body.
import type { FoodInput, FoodSource, FoodView, ManufacturerView, NutritionBasis } from '@/api/types'
import { formatAmount, parseNumber } from './nutrition'

export interface PortionDraft {
  id: number | null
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
  /** Log mode only: grams eaten. */
  amountGrams: string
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
    amountGrams: '',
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
    amountGrams: '',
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
  }
  return { input, errors }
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
