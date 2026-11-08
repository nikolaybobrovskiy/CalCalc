import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { reactive, ref } from 'vue'

vi.mock('virtual:pwa-register/vue', () => ({ useRegisterSW: () => ({ needRefresh: ref(false), updateServiceWorker: vi.fn() }) }))
vi.mock('@/session', () => ({
  session: { state: reactive({ ready: true, user: null, offline: false, error: '' }), drain: vi.fn(), invalidate: vi.fn(), canAdmin: vi.fn(() => false) },
  announceSessionChange: vi.fn(),
}))
import App from './App.vue'

beforeEach(() => {
  localStorage.removeItem('calcalc.theme')
  delete document.documentElement.dataset.theme
})
afterEach(() => {
  localStorage.removeItem('calcalc.theme')
  delete document.documentElement.dataset.theme
})

it('offers the current look and all six reference themes, even before sign-in', async () => {
  const wrapper = mount(App, { global: { stubs: ['ScreenView', 'SyncStatus'] } })
  try {
    await wrapper.get('[data-test="app-menu-trigger"]').trigger('click')
    const picker = wrapper.get('select[aria-label="Theme"]')
    expect(picker.findAll('option').map((option) => option.text())).toEqual([
      'Current (system)', 'Peach', 'Terminal', 'Violet OLED', 'Ocean', 'Paper', 'Sunset card',
    ])
    await picker.setValue('peach')
    expect(document.documentElement.dataset.theme).toBe('peach')
    expect(localStorage.getItem('calcalc.theme')).toBe('peach')
    expect(wrapper.find('input[autocomplete="username"]').exists()).toBe(true)
  } finally {
    wrapper.unmount()
  }
})
