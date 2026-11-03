import { ref, shallowRef } from 'vue'
import { ApiError, type ApiResponse } from '@/api/client'
import { createEntry } from '@/data/repo'
import type { EntryCreate, EntryView } from '@/api/types'
import { newUuid } from '@/lib/uuid'

export const SAVE_TIMEOUT_MS = 15_000

/**
 * The states of a save. A save goes to the device's store (design: Offline sync), so `saved` means
 * saved on this device; the header's sync status says whether it has reached the server. Only an
 * entry of a day before the window is saved straight on the server, and only there can a save go
 * without an answer.
 *
 * - `idle`: nothing sent yet.
 * - `saving`: the save is running.
 * - `saved`: the save is stored.
 * - `failed`: the save was refused (validation or another error). Nothing was saved.
 * - `uncertain`: no answer (timeout or network failure); the save may or may not have
 *   happened. Retrying is safe: an entry change repeats the same values, and a new entry reuses
 *   the same entry id.
 */
export type SaveState = 'idle' | 'saving' | 'saved' | 'failed' | 'uncertain'

/** An entry form's values: the create body without the id, which useSave owns. */
export type EntryForm = Omit<EntryCreate, 'id'>

export interface SaveOptions {
  timeoutMs?: number
  newId?: () => string
  create?: (body: EntryCreate, signal: AbortSignal) => Promise<ApiResponse<EntryView>>
}

/**
 * Wraps a create or update call for one form. The entry id is generated once per form
 * (`newUuid()`), so every retry sends the same id and at most one entry is logged. Each attempt
 * has a 15 s timeout; a timeout or network failure gives `uncertain`.
 *
 * A form outlives nobody. Once the user has chosen to leave it (or its screen is gone) the
 * caller runs `discard()`, which retires the form for good: the running request is aborted, its
 * answer is ignored and nothing is sent again.
 */
export function useSave(options: SaveOptions = {}) {
  const timeoutMs = options.timeoutMs ?? SAVE_TIMEOUT_MS
  const create = options.create ?? createEntry
  const entryId = (options.newId ?? newUuid)()

  const state = ref<SaveState>('idle')
  const error = shallowRef<ApiError | null>(null)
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
   * runs.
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
      // The form may have been left while the answer was on its way. Stop here, so the saved
      // state cannot act on a form that is gone or on a leave that was already decided.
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

  /**
   * Logs the entry from the form's current values. The answer is the entry as stored, also when an
   * earlier attempt of this form already stored it (the same id is never logged twice).
   */
  function saveEntry(form: EntryForm): Promise<EntryView | null> {
    const snapshot: EntryForm = structuredClone(form)
    const body: EntryCreate = { id: entryId, ...snapshot }
    return track(async (mine) => (await attempt((signal) => create(body, signal), mine)).data)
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

  return { entryId, state, error, saveEntry, run, retry, discard, fieldErrors }
}
