import { ref, shallowRef } from 'vue'
import { ApiError, type ApiResponse } from '@/api/client'
import { createEntry, updateEntry } from '@/data/repo'
import type { EntryCreate, EntryUpdate, EntryView, QuickInput } from '@/api/types'
import { newUuid } from '@/lib/uuid'

export const SAVE_TIMEOUT_MS = 15_000

/**
 * - `idle`: nothing sent yet.
 * - `saving`: a request is running.
 * - `saved`: the server confirmed the save.
 * - `failed`: the server refused (validation or another error answer). Nothing was saved,
 *   unless `entryExists` is true: the entry was created before a follow-up PUT failed.
 * - `uncertain`: no answer (timeout or network failure); the save may or may not have
 *   happened. Retrying is safe because it reuses the same entry id.
 */
export type SaveState = 'idle' | 'saving' | 'saved' | 'failed' | 'uncertain'

/** An entry form's values: the create body without the id, which useSave owns. */
export type EntryForm = Omit<EntryCreate, 'id'>

export interface SaveOptions {
  timeoutMs?: number
  newId?: () => string
  create?: (body: EntryCreate, signal: AbortSignal) => Promise<ApiResponse<EntryView>>
  update?: (id: string, body: EntryUpdate, signal: AbortSignal) => Promise<EntryView>
}

/** True when an existing entry's date or amount differ from the form. */
export function entryDiffers(entry: EntryView, form: EntryForm): { date: boolean; amount: boolean; food: boolean } {
  const date = entry.date !== form.date
  if (form.quick) {
    // A quick entry has no food; "food" here means the stored entry is not a quick entry at all.
    return { date, amount: !sameQuick(entry, form.quick), food: entry.kind !== 'Quick' }
  }
  const amount = form.portionFraction != null
    ? entry.portionFraction !== form.portionFraction
    : entry.grams !== form.grams || entry.portionFraction != null
  const food = form.foodId != null
    ? entry.foodId !== form.foodId
    : form.newFood != null && entry.foodName !== (form.newFood.name ?? '').trim()
  return { date, amount, food }
}

/** True when a stored quick entry already has the values and note of the form. */
function sameQuick(entry: EntryView, quick: QuickInput): boolean {
  const note = (quick.note ?? '').trim()
  return entry.kcal === quick.kcal
    && entry.protein === (quick.protein ?? 0)
    && entry.fat === (quick.fat ?? 0)
    && entry.carbs === (quick.carbs ?? 0)
    && (entry.note ?? '') === note
}

/**
 * Wraps a create or update call for one form. The entry id is generated once per form
 * (`newUuid()`), so every retry sends the same id and the server creates at most
 * one entry. Each attempt has a 15 s timeout; a timeout or network failure gives
 * `uncertain`. When `POST /api/entries` answers `200` (the entry already existed from an
 * earlier attempt) and its date or amount differ from the current form, a
 * `PUT /api/entries/{id}` with the current values follows, and only then is the state
 * `saved`. `PUT` cannot change an entry's food, so the forms do not let the food change
 * after an attempt whose outcome is unknown (AddView starts a new form for another food and
 * locks the new-food fields while the state is `uncertain`). If the food still differs, the
 * state is `failed` with a `mismatch` error that tells the user how to fix it.
 *
 * A form outlives nobody. Once the user has chosen to leave it (or its screen is gone) the
 * caller runs `discard()`, which retires the form for good: the running request is aborted, its
 * answer is ignored and nothing is sent again.
 */
export function useSave(options: SaveOptions = {}) {
  const timeoutMs = options.timeoutMs ?? SAVE_TIMEOUT_MS
  const create = options.create ?? createEntry
  const update = options.update ?? updateEntry
  const entryId = (options.newId ?? newUuid)()

  const state = ref<SaveState>('idle')
  const error = shallowRef<ApiError | null>(null)
  /**
   * True once the server has confirmed that the entry exists (POST answered 200 or 201).
   * After that, a failed follow-up PUT does not mean "nothing was saved".
   */
  const entryExists = ref(false)
  let lastRun: ((mine: number) => Promise<unknown>) | null = null
  /** The request of the running attempt, so leaving can stop waiting for it. */
  let running: AbortController | null = null
  /** True once this form is gone; from then on a late answer changes nothing. */
  let discarded = false
  /**
   * Counts the attempts this form has begun. Only the newest attempt may change the form, so an
   * older attempt's answer is stale; `discard()` raises it too, which makes the attempt in flight
   * stale.
   */
  let attempts = 0

  /**
   * Runs one request with its own timeout. `mine` is the attempt this request belongs to: if the
   * form was left or a newer attempt began since, the answer is stale, so nothing that follows it
   * runs — not a follow-up PUT either.
   */
  async function attempt<T>(op: (signal: AbortSignal) => Promise<T>, mine: number): Promise<T> {
    if (discarded || mine !== attempts) {
      throw new ApiError('aborted', 'The form was left.')
    }
    const controller = new AbortController()
    running = controller
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const result = await op(controller.signal)
      // The form may have been left while the answer was on its way. Stop here, so what follows
      // (a follow-up PUT, a saved state) cannot act on a form that is gone or on a leave that
      // was already decided.
      if (discarded || mine !== attempts) {
        throw new ApiError('aborted', 'The form was left.')
      }
      return result
    } finally {
      clearTimeout(timer)
      if (running === controller) {
        running = null
      }
    }
  }

  /**
   * Runs one save attempt with its own timeout. `mine` is the attempt the work belongs to; it is
   * passed along so every request the work sends checks that this attempt is still the current one.
   */
  async function track<T>(work: (mine: number) => Promise<T>): Promise<T | null> {
    if (discarded) {
      return null
    }
    lastRun = work
    const mine = ++attempts
    state.value = 'saving'
    error.value = null
    try {
      const result = await work(mine)
      if (discarded || mine !== attempts) {
        return null
      }
      state.value = 'saved'
      return result
    } catch (e) {
      if (discarded || mine !== attempts) {
        return null
      }
      const apiError = e instanceof ApiError ? e : new ApiError('server', String(e))
      error.value = apiError
      state.value = apiError.kind === 'aborted' || apiError.kind === 'unreachable' ? 'uncertain' : 'failed'
      return null
    }
  }

  /** Creates the entry from the form's current values (POST, then PUT if needed). */
  function saveEntry(form: EntryForm): Promise<EntryView | null> {
    const snapshot: EntryForm = structuredClone(form)
    return track(async (mine) => {
      const body: EntryCreate = { id: entryId, ...snapshot }
      const response = await attempt((signal) => create(body, signal), mine)
      entryExists.value = true
      if (response.status !== 200) {
        return response.data
      }
      const differs = entryDiffers(response.data, snapshot)
      if (differs.food) {
        throw new ApiError('mismatch', 'An earlier attempt already saved this entry with different food details. Delete that entry from the day screen and log it again.', 200)
      }
      if (!differs.date && !differs.amount) {
        return response.data
      }
      const change: EntryUpdate = {
        date: snapshot.date,
        grams: snapshot.portionFraction != null ? null : snapshot.grams,
        portionFraction: snapshot.portionFraction,
      }
      if (snapshot.quick) {
        change.quick = snapshot.quick
      }
      // The same attempt: if the form was left while the answer was on its way, this throws
      // instead of sending a PUT for a form nobody is looking at any more.
      return attempt((signal) => update(entryId, change, signal), mine)
    })
  }

  /** Runs any other save call (food or entry update) with the same states and timeout. */
  function run<T>(op: (signal: AbortSignal) => Promise<T>): Promise<T | null> {
    return track((mine) => attempt(op, mine))
  }

  /** Repeats the last save with the same values and the same entry id. */
  function retry(): Promise<unknown> {
    return lastRun && !discarded ? track(lastRun) : Promise.resolve(null)
  }

  /**
   * Retires this form for good: the user left it, or its screen is gone. The running request is
   * aborted, the state goes back to idle and every later answer is ignored, so nothing asks about,
   * saves, toasts or navigates from a form that was left. There is no way back.
   */
  function discard(): void {
    discarded = true
    attempts++
    running?.abort()
    running = null
    state.value = 'idle'
    error.value = null
  }

  /** Field errors of the last failed save, keyed by camelCase JSON path. */
  function fieldErrors(): Record<string, string[]> {
    return error.value?.fieldErrors ?? {}
  }

  return { entryId, state, error, entryExists, saveEntry, run, retry, discard, fieldErrors }
}
