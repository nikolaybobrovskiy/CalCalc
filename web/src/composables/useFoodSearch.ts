import { onScopeDispose, ref, shallowRef, watch } from 'vue'
import { ApiError } from '@/api/client'
import { dataVersion } from '@/data/changes'
import { searchFoods } from '@/data/repo'
import type { FoodSearchItem } from '@/api/types'

export const SEARCH_DEBOUNCE_MS = 150

type SearchFn = (q: string, limit: number, signal: AbortSignal) => Promise<FoodSearchItem[]>

/**
 * Search as you type: waits 150 ms after the last change of `query`, cancels the previous
 * request with an AbortController, and drops any response that is not for the latest
 * request (sequence number), so results never jump back to an older query.
 */
export function useFoodSearch(search: SearchFn = searchFoods, limit = 20) {
  const query = ref('')
  const results = shallowRef<FoodSearchItem[]>([])
  const loading = ref(false)
  const error = shallowRef<ApiError | null>(null)
  /** The query the current results belong to. */
  const resultsQuery = ref<string | null>(null)

  let sequence = 0
  let controller: AbortController | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  /** True once the search is stopped for good; from then on nothing is sent. */
  let stopped = false

  async function run(): Promise<void> {
    timer = null
    if (stopped) {
      return
    }
    controller?.abort()
    const current = new AbortController()
    controller = current
    const mine = ++sequence
    const q = query.value
    loading.value = true
    try {
      const items = await search(q, limit, current.signal)
      if (mine !== sequence) {
        return
      }
      results.value = items
      resultsQuery.value = q
      error.value = null
    } catch (e) {
      if (mine !== sequence) {
        return
      }
      error.value = e instanceof ApiError ? e : new ApiError('server', String(e))
    } finally {
      if (mine === sequence) {
        loading.value = false
      }
    }
  }

  /**
   * Schedules a search after the debounce delay. The request in flight is for an older
   * query, so it is cancelled and its answer dropped right away, not when the next one starts.
   */
  function schedule(): void {
    if (stopped) {
      return
    }
    if (timer !== null) {
      clearTimeout(timer)
    }
    sequence++
    controller?.abort()
    controller = null
    loading.value = true
    timer = setTimeout(() => void run(), SEARCH_DEBOUNCE_MS)
  }

  /** Runs the search for the current query now (for example after a favourite toggle). */
  function refresh(): Promise<void> {
    if (timer !== null) {
      clearTimeout(timer)
    }
    return run()
  }

  /**
   * Stops searching for good: a waiting search is dropped, the request in flight is cancelled and
   * its answer ignored, and nothing is sent again (the screen using it is finished or gone).
   */
  function stop(): void {
    stopped = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    sequence++
    controller?.abort()
    controller = null
    loading.value = false
  }

  watch(query, schedule)

  // A sync or a local write changed the foods on this device: run the current query again.
  watch(dataVersion, () => {
    if (timer === null) {
      void run()
    }
  })

  // The empty query lists favourites and recently used foods, so load it straight away.
  void run()

  onScopeDispose(stop)

  return { query, results, resultsQuery, loading, error, refresh, stop }
}
