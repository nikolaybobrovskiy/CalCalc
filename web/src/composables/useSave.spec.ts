import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type ApiResponse } from '@/api/client'
import type { EntryCreate, EntryView } from '@/api/types'
import { SAVE_TIMEOUT_MS, useSave, type EntryForm } from './useSave'

const ID = '6f1c1d6e-3b0a-4f53-9a57-2f0f6c3f1a10'

function view(overrides: Partial<EntryView> = {}): EntryView {
  return {
    id: ID, date: '2026-11-01', foodId: '7', foodName: 'Buckwheat, boiled', manufacturerName: null,
    grams: 180, portionFraction: null, kcal: 198, protein: 7.6, fat: 2, carbs: 38.3, kcalPerPortion: null, proteinPerPortion: null, fatPerPortion: null, carbsPerPortion: null, kcalPer100g: null, proteinPer100g: null, fatPer100g: null, carbsPer100g: null,
    ...overrides,
  }
}

const form: EntryForm = { date: '2026-11-01', foodId: '7', newFood: null, grams: 180, portionFraction: null }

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

  it('reports failed for a validation error', async () => {
    const create = vi.fn(async (): Promise<ApiResponse<EntryView>> => {
      throw new ApiError('validation', 'One or more validation errors occurred.', 400, { grams: ['Must be more than 0 and at most 5000 g.'] })
    })
    const save = useSave({ create, newId: () => ID })

    await save.saveEntry({ ...form, grams: 6000 })

    expect(save.state.value).toBe('failed')
    expect(save.fieldErrors()).toEqual({ grams: ['Must be more than 0 and at most 5000 g.'] })
  })

  it('stops a running save when the form is gone', async () => {
    const create = vi.fn((_body: EntryCreate, signal: AbortSignal) => new Promise<ApiResponse<EntryView>>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new ApiError('aborted', 'The request was cancelled.')))
    }))
    const save = useSave({ create, newId: () => ID })

    const done = save.saveEntry(form)
    expect(save.state.value).toBe('saving')
    save.discard()

    expect(await done).toBeNull()
    // The form is retired: nothing is left to show or ask about.
    expect(save.state.value).toBe('idle')
    // A discarded form does not send anything again.
    expect(await save.retry()).toBeNull()
    expect(create).toHaveBeenCalledOnce()
  })

  it('drops an answer that arrives after the form is gone', async () => {
    let answer: (response: ApiResponse<EntryView>) => void = () => {}
    const create = vi.fn(() => new Promise<ApiResponse<EntryView>>((resolve) => {
      answer = resolve
    }))
    const save = useSave({ create, newId: () => ID })

    const done = save.saveEntry(form)
    save.discard()
    answer({ status: 201, data: view() })

    expect(await done).toBeNull()
    expect(save.state.value).toBe('idle')
  })

  it('ignores the answer of an older attempt once a newer one has begun', async () => {
    // The attempt counter: only the newest attempt may change the form, so an older answer that
    // arrives late changes nothing.
    const answers: ((response: ApiResponse<EntryView>) => void)[] = []
    const create = vi.fn(() => new Promise<ApiResponse<EntryView>>((resolve) => {
      answers.push(resolve)
    }))
    const save = useSave({ create, newId: () => ID })

    const first = save.saveEntry(form)
    const second = save.saveEntry(form)
    expect(save.state.value).toBe('saving')

    answers[0]({ status: 201, data: view() })
    expect(await first).toBeNull()
    expect(save.state.value).toBe('saving')

    answers[1]({ status: 201, data: view({ grams: 200 }) })
    expect((await second)?.grams).toBe(200)
    expect(save.state.value).toBe('saved')
  })
})
