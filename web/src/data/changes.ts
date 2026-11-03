// Tells the screens and the sync engine that the device's copy changed.
import { ref } from 'vue'

/** Raised after every change of the device's copy (a local write or an applied sync). Screens that show data reload on it. */
export const dataVersion = ref(0)

type WriteListener = () => void
const writeListeners = new Set<WriteListener>()

/** Called after a write on this device (the sync engine syncs after each one while online). */
export function onLocalWrite(listener: WriteListener): () => void {
  writeListeners.add(listener)
  return () => writeListeners.delete(listener)
}

export function notifyDataChanged(): void {
  dataVersion.value++
}

export function notifyLocalWrite(): void {
  notifyDataChanged()
  for (const listener of [...writeListeners]) {
    listener()
  }
}
