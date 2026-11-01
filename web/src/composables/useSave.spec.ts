import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type ApiResponse } from '@/api/client'
import type { EntryCreate, EntryUpdate, EntryView } from '@/api/types'
import { SAVE_TIMEOUT_MS, useSave, type EntryForm } from './useSave'

const ID = '6f1c1d6e-3b0a-4f53-9a57-2f0f6c3f1a10'

function view(overrides: Partial<EntryView> = {}): EntryView {
  return {
    id: ID, date: '2026-11-01', foodId: 7, foodName: 'Buckwheat, boiled', manufacturerName: null,
    grams: 180, portionFraction: null, kcal: 198, protein: 7.6, fat: 2, carbs: 38.3,
    ...overrides,
  }
}

const form: EntryForm = { date: '2026-11-01', foodId: 7, newFood: null, grams: 180, portionFraction: null }

describe('useSave', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('retries with the same entry id', async () => {
    const ids: string[] = []
    const create = vi.fn(async (body: EntryCreate): Promise<ApiResponse<EntryView>> => {
      ids.push(body.id)
      if (ids.length === 1) {
        throw new ApiError('unreachable', 'The server cannot be reached.')
      }
      return { status: 201, data: view() }
    })
    const save = useSave({ create, newId: () => ID })

    await save.saveEntry(form)
    expect(save.state.value).toBe('uncertain')
    await save.retry()
    expect(save.state.value).toBe('saved')
    expect(ids).toEqual([ID, ID])
  })

  it('gives uncertain when the request times out', async () => {
    const create = vi.fn((_body: EntryCreate, signal: AbortSignal) => new Promise<ApiResponse<EntryView>>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new ApiError('aborted', 'The request was cancelled.')))
    }))
    const save = useSave({ create, newId: () => ID })

    const done = save.saveEntry(form)
    expect(save.state.value).toBe('saving')
    await vi.advanceTimersByTimeAsync(SAVE_TIMEOUT_MS - 1)
    expect(save.state.value).toBe('saving')
    await vi.advanceTimersByTimeAsync(1)
    expect(await done).toBeNull()
    expect(save.state.value).toBe('uncertain')
  })

  it('sends a PUT with the current values when POST returns 200 with different values', async () => {
    // The first attempt saved 180 g on the 1st; the form now says 200 g on the 2nd.
    const create = vi.fn(async (): Promise<ApiResponse<EntryView>> => ({ status: 200, data: view() }))
    const updates: { id: string; body: EntryUpdate }[] = []
    const update = vi.fn(async (id: string, body: EntryUpdate) => {
      updates.push({ id, body })
      return view({ date: '2026-11-02', grams: 200, kcal: 220 })
    })
    const save = useSave({ create, update, newId: () => ID })

    const result = await save.saveEntry({ ...form, date: '2026-11-02', grams: 200 })

    expect(updates).toEqual([{ id: ID, body: { date: '2026-11-02', grams: 200, portionFraction: null } }])
    expect(result?.grams).toBe(200)
    expect(save.state.value).toBe('saved')
  })

  it('sends the fraction in the PUT when the form uses a portion fraction', async () => {
    const create = vi.fn(async (): Promise<ApiResponse<EntryView>> => ({ status: 200, data: view({ grams: 100, portionFraction: 0.5 }) }))
    const update = vi.fn(async () => view({ grams: 200, portionFraction: 1 }))
    const save = useSave({ create, update, newId: () => ID })

    await save.saveEntry({ ...form, grams: null, portionFraction: 1 })

    expect(update).toHaveBeenCalledWith(ID, { date: '2026-11-01', grams: null, portionFraction: 1 }, expect.anything())
    expect(save.state.value).toBe('saved')
  })

  it('sends no PUT when POST returns 200 with identical values', async () => {
    const create = vi.fn(async (): Promise<ApiResponse<EntryView>> => ({ status: 200, data: view() }))
    const update = vi.fn(async () => view())
    const save = useSave({ create, update, newId: () => ID })

    await save.saveEntry(form)

    expect(update).not.toHaveBeenCalled()
    expect(save.state.value).toBe('saved')
    expect(save.entryExists.value).toBe(true)
  })

  it('marks the entry as existing when the follow-up PUT is rejected', async () => {
    const create = vi.fn(async (): Promise<ApiResponse<EntryView>> => ({ status: 200, data: view() }))
    const update = vi.fn(async (): Promise<EntryView> => {
      throw new ApiError('validation', 'One or more validation errors occurred.', 400, { grams: ['Must be more than 0 and at most 5000 g.'] })
    })
    const save = useSave({ create, update, newId: () => ID })

    await save.saveEntry({ ...form, grams: 6000 })

    expect(save.state.value).toBe('failed')
    expect(save.error.value?.kind).toBe('validation')
    expect(save.entryExists.value).toBe(true)
  })

  it('gives uncertain when the follow-up PUT gets no answer, and retry repeats POST and PUT', async () => {
    const create = vi.fn(async (): Promise<ApiResponse<EntryView>> => ({ status: 200, data: view() }))
    const update = vi.fn(async (): Promise<EntryView> => {
      if (update.mock.calls.length === 1) {
        throw new ApiError('unreachable', 'The server cannot be reached.')
      }
      return view({ grams: 200, kcal: 220 })
    })
    const save = useSave({ create, update, newId: () => ID })

    await save.saveEntry({ ...form, grams: 200 })
    expect(save.state.value).toBe('uncertain')
    expect(save.entryExists.value).toBe(true)

    await save.retry()
    expect(create).toHaveBeenCalledTimes(2)
    expect(update).toHaveBeenLastCalledWith(ID, { date: '2026-11-01', grams: 200, portionFraction: null }, expect.anything())
    expect(save.state.value).toBe('saved')
  })

  it('reports a mismatch without a PUT when the saved entry has a different new-food name', async () => {
    const create = vi.fn(async (): Promise<ApiResponse<EntryView>> => ({ status: 200, data: view({ foodName: 'Syrniki' }) }))
    const update = vi.fn(async () => view())
    const save = useSave({ create, update, newId: () => ID })
    const newFood = {
      name: 'Syrniki with raisins', manufacturerId: null, basis: 'Per100g' as const, kcal: 220, protein: 15, fat: 10, carbs: 18,
      standardPortionGrams: null, isFavorite: false, source: 'Manual' as const, portions: [],
    }

    await save.saveEntry({ date: '2026-11-01', foodId: null, newFood, grams: 150, portionFraction: null })

    expect(update).not.toHaveBeenCalled()
    expect(save.state.value).toBe('failed')
    expect(save.error.value?.kind).toBe('mismatch')
  })

  it('reports failed for a validation error', async () => {
    const create = vi.fn(async (): Promise<ApiResponse<EntryView>> => {
      throw new ApiError('validation', 'One or more validation errors occurred.', 400, { grams: ['Must be more than 0 and at most 5000 g.'] })
    })
    const save = useSave({ create, newId: () => ID })

    await save.saveEntry({ ...form, grams: 6000 })

    expect(save.state.value).toBe('failed')
    expect(save.fieldErrors()).toEqual({ grams: ['Must be more than 0 and at most 5000 g.'] })
  })
})
