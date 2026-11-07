import { mount, flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { reactive, ref } from 'vue'
vi.mock('virtual:pwa-register/vue', () => ({ useRegisterSW: () => ({ needRefresh: ref(false), updateServiceWorker: vi.fn() }) }))
vi.mock('@/session', () => ({
  session: { state: reactive({ ready: true, user: null, offline: false, error: '' }), drain: vi.fn(), invalidate: vi.fn(), canAdmin: vi.fn(() => false) },
  announceSessionChange: vi.fn(),
}))
import App from './App.vue'
import { session } from './session'
beforeEach(() => { session.state.user = null; session.state.ready = true; session.state.error = '' })
afterEach(() => vi.unstubAllGlobals())
it('renders a login gate instead of logged-in views or sync status', () => {
  const wrapper = mount(App, { global: { stubs: { ScreenView: { template: '<div>PRIVATE LOGS</div>' }, SyncStatus: { template: '<div>SYNC</div>' } } } })
  expect(wrapper.text()).not.toContain('PRIVATE LOGS')
  expect(wrapper.text()).not.toContain('SYNC')
  expect(wrapper.find('input[autocomplete="username"]').exists()).toBe(true)
  expect(wrapper.find('input[type="password"]').element.getAttribute('value')).toBeNull()
  wrapper.unmount()
})
it('shows login failures without exposing private views', async () => {
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ title: 'Invalid username or password' }), { status: 401 }))
  const wrapper = mount(App, { global: { stubs: ['ScreenView', 'SyncStatus'] } })
  await wrapper.get('input[autocomplete="username"]').setValue('alice')
  await wrapper.get('input[type="password"]').setValue('incorrect password')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toContain('Invalid username or password')
  expect(wrapper.find('screen-view-stub').exists()).toBe(false)
  wrapper.unmount()
})
