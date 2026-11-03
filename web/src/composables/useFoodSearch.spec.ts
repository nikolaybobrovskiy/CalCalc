import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick } from 'vue'
import { SEARCH_DEBOUNCE_MS, useFoodSearch } from './useFoodSearch'
import type { FoodSearchItem } from '@/api/types'

function food(id: string, name: string): FoodSearchItem {
  return {
    id, name, manufacturerId: null, manufacturerName: null, isFavorite: false, basis: 'Per100g',
    kcal: 110, protein: 4, fat: 1, carbs: 21, standardPortionGrams: null, portions: [],
  }
}

/** A search function whose answers the test releases by query text. */
function controlledSearch() {
  const pending = new Map<string, (items: FoodSearchItem[]) => void>()
  const signals = new Map<string, AbortSignal>()
  const search = vi.fn((q: string, _limit: number, signal: AbortSignal) => {
    signals.set(q, signal)
    return new Promise<FoodSearchItem[]>((resolve) => pending.set(q, resolve))
  })
  return { search, pending, signals }
}

async function type(s: ReturnType<typeof useFoodSearch>, text: string): Promise<void> {
  s.query.value = text
  await nextTick()
}

describe('useFoodSearch', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('loads favourites and recent foods for the empty query on start', async () => {
    const search = vi.fn(async (_q: string, _limit: number, _signal: AbortSignal) => [food('f1', 'Buckwheat, boiled')])
    const scope = effectScope()
    const s = scope.run(() => useFoodSearch(search))!
    await vi.runAllTimersAsync()

    expect(search).toHaveBeenCalledTimes(1)
    expect(search.mock.calls[0]![0]).toBe('')
    expect(s.results.value.map((f) => f.name)).toEqual(['Buckwheat, boiled'])
    scope.stop()
  })

  it('drops a stale response that arrives after a newer one', async () => {
    const { search, pending, signals } = controlledSearch()
    const scope = effectScope()
    const s = scope.run(() => useFoodSearch(search))!

    await type(s, 'bu')
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS)
    await type(s, 'buck')
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS)

    expect(signals.get('bu')!.aborted).toBe(true)

    pending.get('buck')!([food('f1', 'Buckwheat, boiled')])
    await vi.runAllTimersAsync()
    // The older query answers last; its results must not replace the newer ones.
    pending.get('bu')!([food('f2', 'Bulgur'), food('f1', 'Buckwheat, boiled')])
    await vi.runAllTimersAsync()

    expect(s.results.value.map((f) => f.name)).toEqual(['Buckwheat, boiled'])
    expect(s.resultsQuery.value).toBe('buck')
    expect(s.loading.value).toBe(false)
    scope.stop()
  })

  it('drops an older response that arrives while the newer query is still waiting for the debounce', async () => {
    const { search, pending, signals } = controlledSearch()
    const scope = effectScope()
    const s = scope.run(() => useFoodSearch(search))!

    await type(s, 'bu')
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS)
    await type(s, 'buck')
    expect(signals.get('bu')!.aborted).toBe(true)

    // 'bu' answers before the 'buck' request has even been sent.
    pending.get('bu')!([food('f2', 'Bulgur')])
    await vi.advanceTimersByTimeAsync(50)
    expect(s.results.value).toEqual([])
    expect(s.loading.value).toBe(true)

    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS)
    pending.get('buck')!([food('f1', 'Buckwheat, boiled')])
    await vi.runAllTimersAsync()
    expect(s.results.value.map((f) => f.name)).toEqual(['Buckwheat, boiled'])
    scope.stop()
  })

  it('waits for typing to pause before searching', async () => {
    const search = vi.fn(async (_q: string, _limit: number, _signal: AbortSignal) => [] as FoodSearchItem[])
    const scope = effectScope()
    const s = scope.run(() => useFoodSearch(search))!
    await vi.runAllTimersAsync()
    search.mockClear()

    for (const q of ['b', 'bu', 'buc']) {
      await type(s, q)
      await vi.advanceTimersByTimeAsync(50)
    }
    expect(search).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS)
    expect(search).toHaveBeenCalledTimes(1)
    expect(search.mock.calls[0]![0]).toBe('buc')
    scope.stop()
  })

  it('sends nothing more once it is stopped', async () => {
    // A screen that was left stops its search: the request in flight is cancelled and its answer
    // ignored, and typing or refresh sends nothing.
    const { search, pending, signals } = controlledSearch()
    const scope = effectScope()
    const s = scope.run(() => useFoodSearch(search))!
    expect(search).toHaveBeenCalledTimes(1)

    s.stop()
    expect(signals.get('')!.aborted).toBe(true)
    pending.get('')!([food('f1', 'Kefir 2.5%')])
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS)
    await type(s, 'yogurt')
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS)
    await s.refresh()

    expect(search).toHaveBeenCalledTimes(1)
    expect(s.results.value).toEqual([])
    expect(s.loading.value).toBe(false)
    scope.stop()
  })

  it('drops a search that is still waiting for the debounce when it is stopped', async () => {
    const search = vi.fn(async (_q: string, _limit: number, _signal: AbortSignal) => [] as FoodSearchItem[])
    const scope = effectScope()
    const s = scope.run(() => useFoodSearch(search))!
    await vi.runAllTimersAsync()
    search.mockClear()

    await type(s, 'kefir')
    s.stop()
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS)
    expect(search).not.toHaveBeenCalled()
    scope.stop()
  })
})
