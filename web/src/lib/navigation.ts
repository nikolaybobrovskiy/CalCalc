import type { Router } from 'vue-router'

/** Goes back in history, or to the day screen when the page was opened directly. */
export function goBack(router: Router): void {
  const state = window.history.state as { back?: string | null } | null
  if (state?.back) {
    router.back()
  } else {
    void router.replace({ name: 'today' })
  }
}
