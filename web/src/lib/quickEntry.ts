// Form values of a quick entry (kcal and optional protein, fat, carbs and a note) and the checks
// that match the server's limits (QuickInput in EntryDtos.cs).
import type { QuickInput } from '@/api/types'
import { formatAmount, parseNumber } from '@/lib/nutrition'

export const QUICK_MAX_KCAL = 10000
export const QUICK_MAX_MACRO = 1000
export const QUICK_MAX_NOTE = 200

export interface QuickDraft {
  kcal: string
  protein: string
  fat: string
  carbs: string
  note: string
}

export function emptyQuickDraft(): QuickDraft {
  return { kcal: '', protein: '', fat: '', carbs: '', note: '' }
}

/** A draft from a stored quick entry. A macro of 0 shows as empty, as it was probably left empty. */
export function quickDraftFrom(entry: { kcal: number; protein: number; fat: number; carbs: number; note?: string | null }): QuickDraft {
  const macro = (value: number): string => (value === 0 ? '' : formatAmount(value))
  return {
    kcal: formatAmount(entry.kcal),
    protein: macro(entry.protein),
    fat: macro(entry.fat),
    carbs: macro(entry.carbs),
    note: entry.note ?? '',
  }
}

function hasOneDecimal(value: number): boolean {
  return Math.abs(Math.round(value * 10) / 10 - value) < 1e-9
}

function checkMacro(text: string, key: 'protein' | 'fat' | 'carbs', errors: Record<string, string[]>): number | null {
  const value = parseNumber(text)
  if (value === null) {
    return null
  }
  if (!Number.isFinite(value)) {
    errors[key] = ['Enter a number.']
  } else if (value < 0) {
    errors[key] = ['Must not be negative.']
  } else if (value > QUICK_MAX_MACRO) {
    errors[key] = [`At most ${QUICK_MAX_MACRO}.`]
  } else if (!hasOneDecimal(value)) {
    errors[key] = ['At most 1 decimal place.']
  }
  return value
}

/** The request values, or field errors keyed by `kcal`, `protein`, `fat`, `carbs` and `note`. */
export function buildQuick(draft: QuickDraft): { input: QuickInput; errors: Record<string, string[]> } {
  const errors: Record<string, string[]> = {}

  const kcal = parseNumber(draft.kcal)
  if (kcal === null) {
    errors.kcal = ['Required.']
  } else if (!Number.isFinite(kcal)) {
    errors.kcal = ['Enter a number.']
  } else if (kcal <= 0 || kcal > QUICK_MAX_KCAL) {
    errors.kcal = [`Must be more than 0 and at most ${QUICK_MAX_KCAL}.`]
  } else if (!hasOneDecimal(kcal)) {
    errors.kcal = ['At most 1 decimal place.']
  }

  const protein = checkMacro(draft.protein, 'protein', errors)
  const fat = checkMacro(draft.fat, 'fat', errors)
  const carbs = checkMacro(draft.carbs, 'carbs', errors)

  const note = draft.note.trim()
  if (note.length > QUICK_MAX_NOTE) {
    errors.note = [`At most ${QUICK_MAX_NOTE} characters.`]
  }

  return {
    input: {
      kcal: kcal !== null && Number.isFinite(kcal) ? kcal : null,
      protein: protein !== null && Number.isFinite(protein) ? protein : null,
      fat: fat !== null && Number.isFinite(fat) ? fat : null,
      carbs: carbs !== null && Number.isFinite(carbs) ? carbs : null,
      note: note === '' ? null : note,
    },
    errors,
  }
}
