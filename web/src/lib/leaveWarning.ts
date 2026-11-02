// The question a form asks before it is left while its last save has not finished or its
// outcome is unknown. Leaving throws away the form and its entry id, so a later save of the
// same food would get a new id and could log it twice.
import type { SaveState } from '@/composables/useSave'

/** Shown when the form is left while a save is still running. */
export const SAVING_LEAVE = 'A save is still running. Leave this form anyway? Check the day screen before logging it again.'

/** Shown when the form is left after an attempt whose outcome is unknown. */
export const UNCERTAIN_LEAVE = 'Not sure the last save went through. Leave this form anyway? Check the day screen before logging it again.'

/** Shown on a screen the user has left when the leave did not finish: its form stays closed. */
export const RETIRED_NOTICE = 'This form was closed. Reload to continue.'

/** The question to ask before leaving in this state, or null when leaving needs no question. */
export function leaveWarning(state: SaveState): string | null {
  if (state === 'saving') {
    return SAVING_LEAVE
  }
  return state === 'uncertain' ? UNCERTAIN_LEAVE : null
}
