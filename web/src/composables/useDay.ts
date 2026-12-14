import { isRef, onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue'
import { ApiError, getServerDay } from '@/api/client'
import { dataVersion } from '@/data/changes'
import { getDay } from '@/data/repo'
import type { DayView } from '@/api/types'

/** Loads a day (entries and totals) in one request and reloads it when the date changes. */
export function useDay(date: Ref<string> | string, load: (date: string, signal: AbortSignal) => Promise<DayView> = getDay) {
  const dateRef = isRef(date) ? date : ref(date)
  const day = shallowRef<DayView | null>(null)
  const loading = ref(false)
  const error = shallowRef<ApiError | null>(null)

  let controller: AbortController | null = null
  onScopeDispose(() => {
    controller?.abort()
    controller = null
  })

  async function refresh(): Promise<void> {
    controller?.abort()
    const current = new AbortController()
    controller = current
    const requested = dateRef.value
    loading.value = true
    try {
      const result = await load(requested, current.signal)
      if (current === controller) {
        day.value = result
        error.value = null
        // Recent days come from IndexedDB. Never block local rendering on the online-only balance.
        if (!('calorieGoal' in result) && navigator.onLine) {
          void getServerDay(requested, current.signal).then(({ calorieGoal }) => {
            if (current === controller) day.value = { ...result, calorieGoal }
          }).catch(() => { /* Offline: keep the local day without a balance. */ })
        }
      }
    } catch (e) {
      if (current === controller) {
        error.value = e instanceof ApiError ? e : new ApiError('server', String(e))
      }
    } finally {
      if (current === controller) {
        loading.value = false
      }
    }
  }

  watch(dateRef, () => {
    day.value = null
    void refresh()
  }, { immediate: true })

  // A local write or a sync changed the device's copy: show the day as it is now.
  watch(dataVersion, () => void refresh())

  return { day, loading, error, refresh }
}
