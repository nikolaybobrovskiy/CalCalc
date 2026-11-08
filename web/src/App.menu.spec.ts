import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { reactive, ref } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'

vi.mock('virtual:pwa-register/vue', () => ({ useRegisterSW: () => ({ needRefresh: ref(false), updateServiceWorker: vi.fn() }) }))
vi.mock('@/session', () => ({
  session: {
    state: reactive({ ready: true, user: null, offline: false, error: '' }),
    drain: vi.fn(async () => undefined), invalidate: vi.fn(async () => undefined), canAdmin: vi.fn(() => true),
  },
  announceSessionChange: vi.fn(),
}))
import App from './App.vue'
import { session } from './session'

const admin = { id: '00000000-0000-4000-8000-000000000001', username: 'alice', isAdmin: true, isEnabled: true, isLegacyOwner: false }
let wrapper: VueWrapper | undefined

beforeEach(() => {
  vi.clearAllMocks()
  session.state.user = { ...admin }
  session.state.ready = true
  session.state.offline = false
  vi.mocked(session.canAdmin).mockReturnValue(true)
})
afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  vi.unstubAllGlobals()
})
async function render() {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', component: { template: '<p>Day log</p>' } },
    { path: '/admin', component: { template: '<p>Users</p>' } },
  ] })
  await router.push('/')
  await router.isReady()
  wrapper = mount(App, { global: { plugins: [router], stubs: {
    ScreenView: { template: '<main class="page">Day log</main>' },
    SyncStatus: { template: '<button data-test="sync-status">Synced</button>' },
  } } })
  return { wrapper, router }
}

it('keeps only menu and sync visible, with account settings behind the disclosure', async () => {
  const { wrapper: app, router } = await render()
  const header = app.get('.app-bar')
  expect(header.text()).toBe('Synced')
  expect(header.findAll('button')).toHaveLength(2)
  expect(header.find('select').exists()).toBe(false)
  await header.get('[data-test="app-menu-trigger"]').trigger('click')
  expect(header.text()).toContain('alice')
  expect(header.find('select[aria-label="Theme"]').exists()).toBe(true)
  expect(header.get('a[href="/admin"]').text()).toBe('Users')
  await header.get('a[href="/admin"]').trigger('click')
  await flushPromises()
  expect(router.currentRoute.value.path).toBe('/admin')
  expect(header.find('[data-test="app-menu-panel"]').exists()).toBe(false)
})

it.each(['member', 'offline', 'signed out', 'verifying'])('preserves header permissions for %s', async (kind) => {
  if (kind === 'member') session.state.user = { ...admin, isAdmin: false }
  if (kind === 'offline') session.state.offline = true
  if (kind === 'signed out') session.state.user = null
  if (kind === 'verifying') session.state.ready = false
  vi.mocked(session.canAdmin).mockReturnValue(false)
  const { wrapper: app } = await render()
  const header = app.get('.app-bar')
  expect(header.find('[data-test="sync-status"]').exists()).toBe(kind === 'member')
  await header.get('[data-test="app-menu-trigger"]').trigger('click')
  expect(header.find('a[href="/admin"]').exists()).toBe(false)
  expect(header.find('select[aria-label="Theme"]').exists()).toBe(true)
  expect(header.find('[data-test="app-menu-signout"]').exists()).toBe(kind === 'member' || kind === 'offline')
  expect(header.text().includes('alice')).toBe(kind === 'member' || kind === 'offline')
})

it('routes menu sign-out through the existing session logout flow', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })))
  const { wrapper: app } = await render()
  await app.get('[data-test="app-menu-trigger"]').trigger('click')
  await app.get('[data-test="app-menu-signout"]').trigger('click')
  await flushPromises()
  expect(session.drain).toHaveBeenCalledOnce()
  expect(fetch).toHaveBeenCalledWith('/api/auth/logout', expect.objectContaining({ method: 'POST' }))
  expect(session.invalidate).toHaveBeenCalledOnce()
})
