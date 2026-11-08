import { onBeforeUnmount, ref, type Ref } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate } from 'vue-router'
import type { SaveState } from '@/composables/useSave'
import { leaveWarning } from '@/lib/leaveWarning'
import { t } from '@/locale'

/** The form of a screen, as far as leaving it is concerned. */
export interface LeavingForm {
  state: Ref<SaveState>
  discard(): void
}

/**
 * The one rule for leaving a screen with a form: once a leave is accepted, the screen is finished.
 *
 * Before a leave, the screen asks while its save is running or its outcome is unknown; Cancel
 * keeps everything as it was. Once the leave is accepted (confirmed, or no question was needed),
 * `retired` turns true and the form is discarded for good: no save, retry, toast or navigation
 * comes from this screen again, whatever happens to the navigation afterwards. If that navigation
 * fails or is cancelled, the user stays on the retired screen, which shows a notice with Reload
 * instead of coming back to life. Each screen also checks `retired` before its other requests
 * (search, loading, favourites) and after every await that ends in a toast or a navigation. The one
 * request that can still go out is a manufacturer-name lookup the picker had already scheduled
 * (150 ms) when the leave was accepted; it changes nothing on the server and its fields are locked.
 *
 * `form` returns the screen's current form, because the add screen starts a new one per food.
 */
export function useRetireOnLeave(form: () => LeavingForm): { retired: Readonly<Ref<boolean>> } {
  const retired = ref(false)

  function retire(): void {
    retired.value = true
    form().discard()
  }

  function leave(): boolean {
    if (!retired.value) {
      const question = leaveWarning(form().state.value)
      if (question !== null && !window.confirm(t(question))) {
        return false
      }
      // Decided here, before the next screen loads, so an answer that arrives while it is still
      // loading cannot toast, navigate or save.
      retire()
    }
    return true
  }

  onBeforeRouteLeave(leave)
  // Another item on the same route (ScreenView mounts a new screen for it) is a leave too.
  onBeforeRouteUpdate((to, from) => (to.meta.oneItem && to.path !== from.path ? leave() : true))

  // The screen is gone however it went: nothing from it may act any more.
  onBeforeUnmount(retire)

  return { retired }
}
