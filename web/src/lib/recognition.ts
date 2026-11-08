// Label recognition on the device: the matches for a proposal and the prefilled new-food form.
//
// The server's answer names its matches by integer keys the device does not know, so the matches
// are found here in the device's copy with the server's rules (design item 50): the manufacturer by
// its normalised name (not archived); the foods by the normal search for the proposed name with
// limit 50, that manufacturer's foods first (search order kept in each group), top 5.
import type { FoodSearchItem, ManufacturerView, RecognitionProposal } from '@/api/types'
import { ApiError } from '@/api/client'
import { findManufacturerByName, searchFoods, SEARCH_LIMIT_MAX } from '@/data/repo'
import { PhotoUnusableError } from './imageResize'
import { emptyDraft, type FoodDraft } from './foodDraft'
import { formatInputNumber } from './nutrition'

export const CANDIDATE_LIMIT = 5

export interface RecognitionMatch {
  /** The device's manufacturer with the label's name, or null (none printed, or none known). */
  manufacturer: ManufacturerView | null
  candidates: FoodSearchItem[]
}

export async function matchProposal(proposal: RecognitionProposal): Promise<RecognitionMatch> {
  const name = proposal.name?.trim() ?? ''
  const printed = proposal.manufacturer?.trim() ?? ''
  const manufacturer = printed ? await findManufacturerByName(printed) : null
  if (!name) {
    return { manufacturer, candidates: [] }
  }
  const found = await searchFoods(name, SEARCH_LIMIT_MAX)
  const ordered = manufacturer
    ? [...found.filter((f) => f.manufacturerId === manufacturer.id), ...found.filter((f) => f.manufacturerId !== manufacturer.id)]
    : found
  return { manufacturer, candidates: ordered.slice(0, CANDIDATE_LIMIT) }
}

/** The label's number as printed (not rounded for display), so the saved food keeps it. */
function text(value: number | null): string {
  return value == null ? '' : formatInputNumber(value)
}

/**
 * The new-food form filled from the label (`source = Label`). The manufacturer is the matched one;
 * a printed name with no match is left to the form's picker as its "Create '<name>'" option
 * (see `manufacturerText`), so it is created only if the user taps it.
 */
export function draftFromProposal(proposal: RecognitionProposal, manufacturer: ManufacturerView | null): FoodDraft {
  return {
    ...emptyDraft(proposal.name?.trim() ?? ''),
    manufacturer,
    basis: proposal.basis ?? 'Per100g',
    kcal: text(proposal.kcal),
    protein: text(proposal.protein),
    fat: text(proposal.fat),
    carbs: text(proposal.carbs),
    standardPortionGrams: text(proposal.portionGrams),
    source: 'Label',
  }
}

/** The printed manufacturer name the picker should offer to create, when no manufacturer matched. */
export function manufacturerText(proposal: RecognitionProposal, manufacturer: ManufacturerView | null): string {
  return manufacturer ? '' : proposal.manufacturer?.trim() ?? ''
}

/** The message for a failed label photo: the add screen and the food form show the same ones. */
export function recognitionMessage(e: unknown): string {
  if (e instanceof PhotoUnusableError) {
    return e.message
  }
  if (e instanceof ApiError) {
    if (e.kind === 'unreachable') {
      return 'Server unreachable.'
    }
    return e.reason ? `${e.message} ${e.reason}` : e.message
  }
  return 'The label could not be read.'
}

/** The message for a failed estimate by name (design item 75), shown under the basis row. */
export function estimateMessage(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.kind === 'unreachable') {
      return 'Server unreachable.'
    }
    return e.reason ? `${e.message} ${e.reason}` : e.message
  }
  return 'The values could not be estimated.'
}
