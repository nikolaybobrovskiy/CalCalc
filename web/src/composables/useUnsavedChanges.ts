import { computed, onScopeDispose, reactive, watch, type WatchSource } from 'vue'

// Forms that have unsaved changes. App.vue shows the "new version available" banner only
// when this is empty, so a reload never throws away a form in progress.
const dirtyForms = reactive(new Set<symbol>())

export const hasUnsavedChanges = computed(() => dirtyForms.size > 0)

/** Registers a form as dirty while `isDirty` is true; cleared when the component goes away. */
export function useUnsavedChanges(isDirty: WatchSource<boolean>): void {
  const key = Symbol('form')
  watch(isDirty, (dirty) => {
    if (dirty) {
      dirtyForms.add(key)
    } else {
      dirtyForms.delete(key)
    }
  }, { immediate: true })
  onScopeDispose(() => dirtyForms.delete(key))
}
