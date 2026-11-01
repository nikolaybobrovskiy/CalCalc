import { ref, shallowRef } from 'vue'
import { ApiError, createEntry, updateEntry, type ApiResponse } from '@/api/client'
import type { EntryCreate, EntryUpdate, EntryView } from '@/api/types'

export const SAVE_TIMEOUT_MS = 15_000

/**
 * - `idle`: nothing sent yet.
 * - `saving`: a request is running.
 * - `saved`: the server confirmed the save.
 * - `failed`: the server refused (validation or another error answer); nothing was saved.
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
  const amount = form.portionFraction != null
    ? entry.portionFraction !== form.portionFraction
    : entry.grams !== form.grams || entry.portionFraction != null
  const food = form.foodId != null
    ? entry.foodId !== form.foodId
    : form.newFood != null && entry.foodName !== (form.newFood.name ?? '').trim()
  return { date, amount, food }
}

/**
 * Wraps a create or update call for one form. The entry id is generated once per form
 * (`crypto.randomUUID()`), so every retry sends the same id and the server creates at most
 * one entry. Each attempt has a 15 s timeout; a timeout or network failure gives
 * `uncertain`. When `POST /api/entries` answers `200` (the entry already existed from an
 * earlier attempt) and its date or amount differ from the current form, a
 * `PUT /api/entries/{id}` with the current values follows, and only then is the state
 * `saved`. `PUT` cannot change an entry's food, so the forms do not let the food change
 * after an attempt whose outcome is unknown (AddView starts a new form for another food and
 * locks the new-food fields while the state is `uncertain`). If the food still differs, the
 * state is `failed` with a `mismatch` error that tells the user how to fix it.
 */
export function useSave(options: SaveOptions = {}) {
  const timeoutMs = options.timeoutMs ?? SAVE_TIMEOUT_MS
  const create = options.create ?? createEntry
  const update = options.update ?? updateEntry
  const entryId = (options.newId ?? (() => crypto.randomUUID()))()

  const state = ref<SaveState>('idle')
  const error = shallowRef<ApiError | null>(null)
  /**
   * True once the server has confirmed that the entry exists (POST answered 200 or 201).
   * After that, a failed follow-up PUT does not mean "nothing was saved".
   */
  const entryExists = ref(false)
  let lastRun: (() => Promise<unknown>) | null = null

  /** Runs one request with its own timeout. */
  async function attempt<T>(op: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      return await op(controller.signal)
    } finally {
      clearTimeout(timer)
    }
  }

  async function track<T>(work: () => Promise<T>): Promise<T | null> {
    lastRun = work
    state.value = 'saving'
    error.value = null
    try {
      const result = await work()
      state.value = 'saved'
      return result
    } catch (e) {
      const apiError = e instanceof ApiError ? e : new ApiError('server', String(e))
      error.value = apiError
      state.value = apiError.kind === 'aborted' || apiError.kind === 'unreachable' ? 'uncertain' : 'failed'
      return null
    }
  }

  /** Creates the entry from the form's current values (POST, then PUT if needed). */
  function saveEntry(form: EntryForm): Promise<EntryView | null> {
    const snapshot: EntryForm = structuredClone(form)
    return track(async () => {
      const body: EntryCreate = { id: entryId, ...snapshot }
      const response = await attempt((signal) => create(body, signal))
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
      return attempt((signal) => update(entryId, change, signal))
    })
  }

  /** Runs any other save call (food or entry update) with the same states and timeout. */
  function run<T>(op: (signal: AbortSignal) => Promise<T>): Promise<T | null> {
    return track(() => attempt(op))
  }

  /** Repeats the last save with the same values and the same entry id. */
  function retry(): Promise<unknown> {
    return lastRun ? track(lastRun) : Promise.resolve(null)
  }

  /** Field errors of the last failed save, keyed by camelCase JSON path. */
  function fieldErrors(): Record<string, string[]> {
    return error.value?.fieldErrors ?? {}
  }

  return { entryId, state, error, entryExists, saveEntry, run, retry, fieldErrors }
}
