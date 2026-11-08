import { reactive, readonly } from 'vue'

export interface Toast {
  id: number
  message: string
}

const toasts = reactive<Toast[]>([])
let nextId = 1

/** The global toast area shown by App.vue. */
export function useToasts() {
  function show(message: string | (() => string), durationMs = 4000): void {
    const id = nextId++
    toasts.push({ id, get message() { return typeof message === 'function' ? message() : message } })
    setTimeout(() => dismiss(id), durationMs)
  }

  function dismiss(id: number): void {
    const index = toasts.findIndex((t) => t.id === id)
    if (index >= 0) {
      toasts.splice(index, 1)
    }
  }

  return { toasts: readonly(toasts), show, dismiss }
}
