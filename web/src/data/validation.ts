// The checks of design item 16a that the server runs on a write, run on the device before a change
// is stored, so a form shows its field errors at once, keyed like the server's. The server checks
// again when the change is pushed; a change it rejects reaches the user through the sync engine.
import type { EntryCreate, EntryUpdate, FoodInput, QuickInput } from '@/api/types'
import { barcodeMessage, normalizeBarcode } from '@/lib/barcode'
import { gramsFromFraction, round } from '@/lib/nutrition'
import { normalizeSearch } from './text'

export const MAX_FOOD_NAME = 200
export const MAX_PORTION_NAME = 50
export const MAX_GRAMS = 5000
export const MAX_PORTION_FRACTION = 10
export const MAX_KCAL_PER_100G = 950
export const MAX_MACROS_PER_100G = 100
export const QUICK_MAX_KCAL = 10000
export const QUICK_MAX_MACRO = 1000
export const QUICK_MAX_NOTE = 200

export type FieldErrors = Record<string, string[]>

function add(errors: FieldErrors, key: string, message: string): void {
  ;(errors[key] ??= []).push(message)
}

function oneDecimal(value: number): boolean {
  return Math.abs(Math.round(value * 10) / 10 - value) < 1e-9
}

/** Required, 1 to `max` characters after trimming. */
export function checkName(errors: FieldErrors, key: string, name: string | null | undefined, max: number): boolean {
  if (name == null || name.trim() === '') {
    add(errors, key, 'Required.')
    return false
  }
  if (name.trim().length > max) {
    add(errors, key, `At most ${max} characters.`)
    return false
  }
  return true
}

function checkOneDecimal(errors: FieldErrors, key: string, value: number): boolean {
  if (!oneDecimal(value)) {
    add(errors, key, 'At most 1 decimal place.')
    return false
  }
  return true
}

function checkNutrition(errors: FieldErrors, key: string, value: number | null): boolean {
  if (value == null) {
    add(errors, key, 'Required.')
    return false
  }
  if (value < 0) {
    add(errors, key, 'Must not be negative.')
    return false
  }
  return checkOneDecimal(errors, key, value)
}

/** More than 0, at most 5000, at most 1 decimal. */
export function checkGrams(errors: FieldErrors, key: string, grams: number): boolean {
  if (grams <= 0 || grams > MAX_GRAMS) {
    add(errors, key, `Must be more than 0 and at most ${MAX_GRAMS} g.`)
    return false
  }
  return checkOneDecimal(errors, key, grams)
}

function checkFraction(errors: FieldErrors, key: string, fraction: number): boolean {
  if (fraction <= 0 || fraction > MAX_PORTION_FRACTION) {
    add(errors, key, `Must be more than 0 and at most ${MAX_PORTION_FRACTION}.`)
    return false
  }
  return true
}

/** The food rules of FoodInput.Validate on the server; keys start with `prefix` (for example `newFood.`). */
export function validateFoodInput(errors: FieldErrors, input: FoodInput, prefix = ''): void {
  checkName(errors, `${prefix}name`, input.name, MAX_FOOD_NAME)
  if (input.basis == null) {
    add(errors, `${prefix}basis`, 'Required.')
  }
  if (input.source == null) {
    add(errors, `${prefix}source`, 'Required.')
  }
  // The barcode's form here; that no other food has it is checked against the store (repo).
  const barcode = normalizeBarcode(input.barcode)
  if (barcode.error) {
    add(errors, `${prefix}barcode`, barcodeMessage(barcode.error))
  }

  let valuesValid = true
  valuesValid = checkNutrition(errors, `${prefix}kcal`, input.kcal) && valuesValid
  valuesValid = checkNutrition(errors, `${prefix}protein`, input.protein) && valuesValid
  valuesValid = checkNutrition(errors, `${prefix}fat`, input.fat) && valuesValid
  valuesValid = checkNutrition(errors, `${prefix}carbs`, input.carbs) && valuesValid

  let portionValid = true
  if (input.standardPortionGrams != null) {
    portionValid = checkGrams(errors, `${prefix}standardPortionGrams`, input.standardPortionGrams)
  }

  // The kcal and P+F+C limits apply to the per-100 g equivalent; a per-portion food without a
  // weight has none.
  if (valuesValid && portionValid && input.basis != null && (input.basis === 'Per100g' || input.standardPortionGrams != null)) {
    const per100g = (value: number): number =>
      input.basis === 'Per100g' ? value : round((value * 100) / input.standardPortionGrams!)
    if (per100g(input.kcal!) > MAX_KCAL_PER_100G) {
      add(errors, `${prefix}kcal`, `At most ${MAX_KCAL_PER_100G} kcal per 100 g.`)
    }
    if (per100g(input.protein!) + per100g(input.fat!) + per100g(input.carbs!) > MAX_MACROS_PER_100G + 1e-9) {
      const message = 'Protein, fat and carbs together are at most 100 g per 100 g.'
      add(errors, `${prefix}protein`, message)
      add(errors, `${prefix}fat`, message)
      add(errors, `${prefix}carbs`, message)
    }
  }

  const seen = new Set<string>()
  input.portions.forEach((portion, i) => {
    const key = `${prefix}portions[${i}]`
    if (checkName(errors, `${key}.name`, portion.name, MAX_PORTION_NAME) && !addUnique(seen, normalizeSearch(portion.name!))) {
      add(errors, `${key}.name`, 'A portion with this name already exists for the food.')
    }
    if (portion.grams == null) {
      add(errors, `${key}.grams`, 'Required.')
    } else {
      checkGrams(errors, `${key}.grams`, portion.grams)
    }
  })
}

function addUnique(set: Set<string>, value: string): boolean {
  if (set.has(value)) {
    return false
  }
  set.add(value)
  return true
}

/** The quick entry rules of QuickInput.Validate. */
export function validateQuick(errors: FieldErrors, quick: QuickInput, prefix = 'quick.'): void {
  const kcal = quick.kcal
  if (kcal == null) {
    add(errors, `${prefix}kcal`, 'Required.')
  } else if (kcal <= 0 || kcal > QUICK_MAX_KCAL) {
    add(errors, `${prefix}kcal`, `Must be more than 0 and at most ${QUICK_MAX_KCAL}.`)
  } else {
    checkOneDecimal(errors, `${prefix}kcal`, kcal)
  }
  for (const name of ['protein', 'fat', 'carbs'] as const) {
    const value = quick[name]
    if (value == null) {
      continue
    }
    if (value < 0) {
      add(errors, `${prefix}${name}`, 'Must not be negative.')
    } else if (value > QUICK_MAX_MACRO) {
      add(errors, `${prefix}${name}`, `At most ${QUICK_MAX_MACRO}.`)
    } else {
      checkOneDecimal(errors, `${prefix}${name}`, value)
    }
  }
  if (quick.note != null && quick.note.trim().length > QUICK_MAX_NOTE) {
    add(errors, `${prefix}note`, `At most ${QUICK_MAX_NOTE} characters.`)
  }
}

/** Amount rules: grams 0 < g ≤ 5000 with 1 decimal, fraction 0 < f ≤ 10. */
function validateAmount(errors: FieldErrors, grams: number | null, fraction: number | null, exactlyOne: boolean): void {
  if (grams != null && fraction != null) {
    add(errors, 'grams', 'Send only one of grams and portionFraction.')
    return
  }
  if (exactlyOne && grams == null && fraction == null) {
    add(errors, 'grams', 'Send one of grams and portionFraction.')
    return
  }
  if (grams != null) {
    checkGrams(errors, 'grams', grams)
  }
  if (fraction != null) {
    checkFraction(errors, 'portionFraction', fraction)
  }
}

/** EntryCreate.Validate: exactly one of food, new food and quick, and the amount rules. */
export function validateEntryCreate(body: EntryCreate): FieldErrors {
  const errors: FieldErrors = {}
  if (!body.id) {
    add(errors, 'id', 'Required.')
  }
  if (!body.date) {
    add(errors, 'date', 'Required.')
  }
  const sources = (body.foodId == null ? 0 : 1) + (body.newFood == null ? 0 : 1) + (body.quick == null ? 0 : 1)
  if (sources !== 1) {
    add(errors, 'foodId', 'Send exactly one of foodId, newFood and quick.')
  }
  if (body.newFood) {
    validateFoodInput(errors, body.newFood, 'newFood.')
  }
  if (body.quick) {
    validateQuick(errors, body.quick)
    if (body.grams != null || body.portionFraction != null) {
      add(errors, 'grams', 'A quick entry has no grams or portion fraction.')
    }
  } else {
    validateAmount(errors, body.grams, body.portionFraction, true)
  }
  return errors
}

/** EntryUpdate.Validate: the date, at most one amount, and quick values when sent. */
export function validateEntryUpdate(body: EntryUpdate): FieldErrors {
  const errors: FieldErrors = {}
  if (!body.date) {
    add(errors, 'date', 'Required.')
  }
  validateAmount(errors, body.grams, body.portionFraction, false)
  if (body.quick) {
    validateQuick(errors, body.quick)
  }
  return errors
}

/** The grams a fraction converts to must also meet the grams rule (0 < g ≤ 5000). */
export function checkGramsFromFraction(errors: FieldErrors, standardPortionGrams: number, fraction: number): void {
  const grams = gramsFromFraction(standardPortionGrams, fraction)
  if (grams <= 0 || grams > MAX_GRAMS) {
    add(errors, 'portionFraction', `This fraction gives ${grams} g; the amount must be more than 0 and at most ${MAX_GRAMS} g.`)
  }
}

export function addError(errors: FieldErrors, key: string, message: string): void {
  add(errors, key, message)
}

export function hasErrors(errors: FieldErrors): boolean {
  return Object.keys(errors).length > 0
}
