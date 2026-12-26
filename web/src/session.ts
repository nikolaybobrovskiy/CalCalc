import { reactive } from 'vue'
import { ApiError, request, setSessionFailureHandler } from '@/api/client'
import { closeLocalDb, localAccountId, lockLocalAccount, selectLocalAccount } from '@/data/db'
import { appSync } from '@/data/appSync'
import { useToasts } from '@/composables/useToasts'
import { newUuid } from '@/lib/uuid'
export interface AuthUser { id: string; username: string; isAdmin: boolean; isEnabled: boolean; isLegacyOwner: boolean }
const ACCOUNT_KEY = 'calcalc.account'
const EVENT_KEY = 'calcalc.sessionEvent'
// BroadcastChannel also delivers to other channel objects in this document.
const sessionSender = newUuid()
function cachedAccount(): AuthUser | null {
  try {
    const value = JSON.parse(localStorage.getItem(ACCOUNT_KEY) ?? 'null') as AuthUser | null
    return value && /^[0-9a-f-]{36}$/i.test(value.id) && typeof value.username === 'string' && value.isEnabled === true ? value : null
  } catch { return null }
}
export function createSession(reload: () => void = () => window.location.reload()) {
  const state = reactive({ user: null as AuthUser | null, ready: false, offline: false, error: '' })
  let invalidating: Promise<void> | null = null
  let booting: Promise<void> | null = null
  let checking: AbortController | null = null
  let ended = false
  async function drain(): Promise<void> {
    ended = true
    checking?.abort()
    state.user = null
    state.ready = false
    const { toasts, dismiss } = useToasts()
    for (const toast of [...toasts]) dismiss(toast.id)
    lockLocalAccount()
    appSync.stop()
    await appSync.idle()
    // The last in-flight sync may have produced another account-specific notice.
    for (const toast of [...toasts]) dismiss(toast.id)
    await closeLocalDb()
  }
  function invalidate(): Promise<void> {
    localStorage.removeItem(ACCOUNT_KEY)
    if (!invalidating) invalidating = drain().then(reload)
    return invalidating
  }
  async function verify(): Promise<void> {
    if (ended || checking) return
    const controller = new AbortController()
    checking = controller
    const timeout = setTimeout(() => controller.abort(), 10_000)
    try {
      const { data } = await request<AuthUser>('GET', '/api/auth/me', undefined, controller.signal)
      if (ended) return
      if (state.user) {
        const roleChanged = !state.offline && data?.isAdmin !== state.user.isAdmin
        if (!data?.isEnabled || data.id !== localAccountId() || roleChanged) return invalidate()
      }
      if (!data?.isEnabled) throw new Error('This account is disabled.')
      // Do not reopen the database or remount an editor when the cached user is confirmed.
      const start = !state.user || state.offline
      if (!state.user) await selectLocalAccount(data)
      if (ended) {
        lockLocalAccount()
        return
      }
      localStorage.setItem(ACCOUNT_KEY, JSON.stringify(data))
      state.user = data
      state.offline = false
      state.ready = true
      if (start) appSync.start()
    } catch (error) {
      if (ended) return
      if (error instanceof ApiError && (error.status === 401 || error.status === 403 || error.kind === 'session')) {
        if (state.user) return invalidate()
        localStorage.removeItem(ACCOUNT_KEY)
      } else if (!state.user) {
        state.error = error instanceof Error ? error.message : 'Unable to verify session.'
      }
      state.ready = true
    } finally {
      clearTimeout(timeout)
      checking = null
    }
  }
  function boot(): Promise<void> {
    if (booting) return booting
    lockLocalAccount()
    booting = (async () => {
      const cached = cachedAccount()
      if (cached) {
        // Even manual sync triggers must wait for /me. The journal only needs IndexedDB.
        appSync.stop()
        try {
          await selectLocalAccount(cached)
          if (ended) {
            lockLocalAccount()
            return
          }
          state.user = cached
          state.offline = true
          state.ready = true
        } catch {
          lockLocalAccount()
        }
      }
      // Only the admin route awaits this promise; App renders as soon as ready is set.
      await verify()
    })()
    return booting
  }
  return { state, boot, verify, invalidate, drain, canAdmin: () => !!state.user?.isAdmin && !state.offline }
}
export const session = createSession()

export function installSessionEvents(): () => void {
  setSessionFailureHandler(() => { void session.invalidate() })
  const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('calcalc.session') : null
  const changed = (): void => { void session.invalidate() }
  const storage = (event: StorageEvent): void => { if (event.key === EVENT_KEY || event.key === null) changed() }
  const revalidate = (): void => { if (session.state.user) void session.verify() }
  const visible = (): void => { if (document.visibilityState === 'visible') void revalidate() }
  // A server or tunnel may recover without a browser online event.
  const retry = setInterval(() => { if (session.state.offline && navigator.onLine) visible() }, 30_000)
  if (channel) channel.onmessage = (event: MessageEvent) => {
    if (event.data?.sender !== sessionSender) changed()
  }
  window.addEventListener('storage', storage)
  window.addEventListener('online', revalidate)
  document.addEventListener('visibilitychange', visible)
  return () => {
    clearInterval(retry)
    setSessionFailureHandler(() => undefined)
    channel?.close()
    window.removeEventListener('storage', storage)
    window.removeEventListener('online', revalidate)
    document.removeEventListener('visibilitychange', visible)
  }
}
export function announceSessionChange(): void {
  localStorage.setItem(EVENT_KEY, newUuid())
  if (typeof BroadcastChannel !== 'undefined') {
    const channel = new BroadcastChannel('calcalc.session')
    channel.postMessage({ sender: sessionSender })
    channel.close()
  }
}

