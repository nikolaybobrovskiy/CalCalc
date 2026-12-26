import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ref } from 'vue'

vi.mock('@/data/appSync', () => ({ appSync: { start: vi.fn(), stop: vi.fn(), idle: vi.fn(async () => undefined) } }))
vi.mock('virtual:pwa-register/vue', () => ({ useRegisterSW: () => ({ needRefresh: ref(false), updateServiceWorker: vi.fn() }) }))

// BroadcastChannel excludes the sending object, NOT other objects in its document.
class FakeBroadcastChannel {
  static channels = new Set<FakeBroadcastChannel>()
  onmessage: ((event: MessageEvent) => void) | null = null
  constructor(readonly name: string) { FakeBroadcastChannel.channels.add(this) }
  postMessage(data: unknown): void {
    for (const channel of FakeBroadcastChannel.channels) {
      if (channel !== this && channel.name === this.name) {
        queueMicrotask(() => { if (FakeBroadcastChannel.channels.has(channel)) channel.onmessage?.(new MessageEvent('message', { data })) })
      }
    }
  }
  close(): void { FakeBroadcastChannel.channels.delete(this) }
}
const user = { id: '00000000-0000-4000-8000-000000000001', username: 'alice', isAdmin: false, isEnabled: true, isLegacyOwner: false }
const browserWindow = window
const reload = vi.fn()
let auth: typeof import('./session')
let db: typeof import('./data/db')
let sync: typeof import('./data/appSync')
let uninstall: (() => void) | undefined
let wrapper: VueWrapper | undefined
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}
beforeEach(async () => {
  vi.resetModules()
  vi.clearAllMocks()
  localStorage.clear()
  globalThis.indexedDB = new IDBFactory()
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel)
  const testWindow = Object.create(browserWindow)
  Object.defineProperty(testWindow, 'location', { value: { reload } })
  testWindow.addEventListener = browserWindow.addEventListener.bind(browserWindow)
  testWindow.removeEventListener = browserWindow.removeEventListener.bind(browserWindow)
  vi.stubGlobal('window', testWindow)
  auth = await import('./session')
  db = await import('./data/db')
  sync = await import('./data/appSync')
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(user))))
})
afterEach(async () => {
  wrapper?.unmount()
  wrapper = undefined
  uninstall?.()
  uninstall = undefined
  const { setSessionFailureHandler } = await import('./api/client')
  setSessionFailureHandler(() => undefined)
  for (const channel of FakeBroadcastChannel.channels) channel.close()
  await db.closeLocalDb()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
async function bootWithEvents(): Promise<void> {
  await auth.session.boot()
  uninstall = auth.installSessionEvents()
}

it('keeps the announcing tab alive until its deferred login HTTP request completes', async () => {
  const login = deferred<Response>()
  vi.stubGlobal('fetch', vi.fn(() => login.promise))
  auth.session.state.ready = true
  uninstall = auth.installSessionEvents()
  const LoginView = (await import('./views/LoginView.vue')).default
  wrapper = mount(LoginView)
  await wrapper.get('input[name="username"]').setValue('alice')
  await wrapper.get('input[name="password"]').setValue('password')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(fetch).toHaveBeenCalledWith('/api/auth/login', expect.anything())
  expect(sync.appSync.stop).not.toHaveBeenCalled()
  expect(reload).not.toHaveBeenCalled()
  expect(auth.session.state.ready).toBe(true)
  login.resolve(new Response(JSON.stringify(user)))
  await flushPromises()
  expect(sync.appSync.stop).toHaveBeenCalledOnce()
  expect(reload).toHaveBeenCalledOnce()
})

it('clears private toasts immediately and keeps late sync toasts hidden while draining', async () => {
  await bootWithEvents()
  const { useToasts } = await import('./composables/useToasts')
  const toasts = useToasts()
  const App = (await import('./App.vue')).default
  wrapper = mount(App, { global: { stubs: ['ScreenView', 'SyncStatus', 'RouterLink'] } })
  toasts.show('PRIVATE Alice entry note')
  await flushPromises()
  expect(wrapper.text()).toContain('PRIVATE Alice entry note')
  const idle = deferred<void>()
  vi.mocked(sync.appSync.idle).mockReturnValueOnce(idle.promise)
  const draining = auth.session.drain()
  expect(toasts.toasts).toHaveLength(0)
  await flushPromises()
  expect(wrapper.text()).not.toContain('PRIVATE')
  toasts.show('PRIVATE late Alice sync conflict')
  await flushPromises()
  expect(wrapper.text()).not.toContain('PRIVATE')
  idle.resolve()
  await draining
  expect(toasts.toasts).toHaveLength(0)
  auth.session.state.user = { ...user, username: 'bob', id: '00000000-0000-4000-8000-000000000002' }
  auth.session.state.ready = true
  await flushPromises()
  await wrapper.get('[data-test="app-menu-trigger"]').trigger('click')
  expect(wrapper.text()).toContain('bob')
  expect(wrapper.text()).not.toContain('PRIVATE')
})

it('does not reload during the announcing tab’s deferred logout HTTP request', async () => {
  await bootWithEvents()
  const logout = deferred<Response>()
  vi.stubGlobal('fetch', vi.fn(() => logout.promise))
  const App = (await import('./App.vue')).default
  wrapper = mount(App, { global: { stubs: ['ScreenView', 'SyncStatus', 'RouterLink'] } })
  await wrapper.get('[data-test="app-menu-trigger"]').trigger('click')
  await wrapper.get('[data-test="app-menu-signout"]').trigger('click')
  await flushPromises()
  expect(fetch).toHaveBeenCalledWith('/api/auth/logout', expect.anything())
  expect(reload).not.toHaveBeenCalled()
  logout.resolve(new Response('{}'))
  await flushPromises()
  expect(reload).toHaveBeenCalledOnce()
})

it.each(['calcalc.sessionEvent', null])('invalidates on the actual storage event for %s', async (key) => {
  await bootWithEvents()
  browserWindow.dispatchEvent(new StorageEvent('storage', { key }))
  expect(auth.session.state.user).toBeNull()
  expect(db.localAccountId()).toBeNull()
  await flushPromises()
  expect(reload).toHaveBeenCalledOnce()
})

it('ignores unrelated storage events', async () => {
  await bootWithEvents()
  browserWindow.dispatchEvent(new StorageEvent('storage', { key: 'unrelated' }))
  await flushPromises()
  expect(auth.session.state.user).toEqual(user)
  expect(reload).not.toHaveBeenCalled()
})

it.each(['online', 'visibilitychange'])('revalidates identity through the actual %s listener', async (event) => {
  await bootWithEvents()
  const verification = deferred<Response>()
  vi.stubGlobal('fetch', vi.fn(() => verification.promise))
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  if (event === 'online') browserWindow.dispatchEvent(new Event(event))
  else document.dispatchEvent(new Event(event))
  expect(fetch).toHaveBeenCalledWith('/api/auth/me', expect.anything())
  expect(auth.session.state.user).toEqual(user)
  verification.resolve(new Response(JSON.stringify({ ...user, id: '00000000-0000-4000-8000-000000000002' })))
  await flushPromises()
  expect(auth.session.state.user).toBeNull()
  expect(db.localAccountId()).toBeNull()
  expect(reload).toHaveBeenCalledOnce()
})

it('does not revalidate when the document becomes hidden', async () => {
  await bootWithEvents()
  vi.mocked(fetch).mockClear()
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  document.dispatchEvent(new Event('visibilitychange'))
  await flushPromises()
  expect(fetch).not.toHaveBeenCalled()
})

it('resumes sync in place after verifying the same offline account', async () => {
  localStorage.setItem('calcalc.account', JSON.stringify(user))
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline') }))
  await bootWithEvents()
  expect(auth.session.state.offline).toBe(true)
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(user))))
  browserWindow.dispatchEvent(new Event('online'))
  await flushPromises()
  expect(auth.session.state.user).toEqual(user)
  expect(auth.session.state.offline).toBe(false)
  expect(sync.appSync.start).toHaveBeenCalledOnce()
  expect(reload).not.toHaveBeenCalled()
})

it('removes event listeners, closes the channel, and uninstalls the HTTP failure callback', async () => {
  await bootWithEvents()
  uninstall!()
  uninstall = undefined
  expect(FakeBroadcastChannel.channels.size).toBe(0)
  vi.mocked(fetch).mockClear()
  browserWindow.dispatchEvent(new StorageEvent('storage', { key: 'calcalc.sessionEvent' }))
  browserWindow.dispatchEvent(new Event('online'))
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  document.dispatchEvent(new Event('visibilitychange'))
  await flushPromises()
  expect(fetch).not.toHaveBeenCalled()
  const { request } = await import('./api/client')
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })))
  await expect(request('GET', '/api/entries')).rejects.toMatchObject({ kind: 'session' })
  expect(auth.session.state.user).toEqual(user)
  expect(sync.appSync.stop).not.toHaveBeenCalled()
  expect(reload).not.toHaveBeenCalled()
})

it.each(['changed', { sender: 'another-document' }])('invalidates promptly on an announcement from another tab channel: %j', async (message) => {
  await bootWithEvents()
  const idle = deferred<void>()
  vi.mocked(sync.appSync.idle).mockReturnValueOnce(idle.promise)
  const otherTab = new FakeBroadcastChannel('calcalc.session')
  otherTab.postMessage(message)
  await Promise.resolve()
  expect(auth.session.state.user).toBeNull()
  expect(db.localAccountId()).toBeNull()
  expect(sync.appSync.stop).toHaveBeenCalledOnce()
  expect(reload).not.toHaveBeenCalled()
  idle.resolve()
  await flushPromises()
  expect(reload).toHaveBeenCalledOnce()
})
