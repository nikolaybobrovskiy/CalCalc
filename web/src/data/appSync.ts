// The app's one sync engine: real HTTP, browser timers, and toasts for changes that were
// overwritten on another device or refused by the server. main.ts starts it.
import { useToasts } from '@/composables/useToasts'
import { t } from '@/locale'
import { createSyncEngine, overwriteMessage, rejectedMessage } from './sync'

const TOAST_MS = 8000

const { show } = useToasts()

export const appSync = createSyncEngine({
  onOverwritten: (event) => show(overwriteMessage(event), TOAST_MS),
  onRejected: (change) => show(() => rejectedMessage(change, t), TOAST_MS),
})
