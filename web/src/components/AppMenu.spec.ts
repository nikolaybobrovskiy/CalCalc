import { mount, flushPromises } from '@vue/test-utils'
import { expect, it, vi } from 'vitest'
import AppMenu from './AppMenu.vue'
import menuSource from './AppMenu.vue?raw'
import baseStyles from '@/styles/base.css?raw'

const admin = { id: '1', username: 'alice', isAdmin: true, isEnabled: true, isLegacyOwner: false }

it('uses defined shared theme variables for every menu style', () => {
  const defaults = new Set([...baseStyles.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1]))
  const consumed = [...menuSource.matchAll(/var\((--[\w-]+)/g)].map((match) => match[1])
  for (const token of consumed) expect(defaults.has(token), `Undefined menu theme variable: ${token}`).toBe(true)
})

it('opens its disclosure with theme and admin controls, then closes on Escape and restores focus', async () => {
  const wrapper = mount(AppMenu, { props: { user: admin, canAdmin: true }, attachTo: document.body, global: { stubs: { RouterLink: { template: '<a><slot /></a>' } } } })
  const trigger = wrapper.get('[data-test="app-menu-trigger"]')
  expect(trigger.attributes('aria-expanded')).toBe('false')
  await trigger.trigger('click')
  expect(wrapper.get('[data-test="app-menu-panel"]').text()).toContain('alice')
  expect(wrapper.get('select[aria-label="Theme"]')).toBeTruthy()
  expect(wrapper.get('a[to="/goal"]').text()).toBe('Calorie plan')
  expect(wrapper.get('a[to="/admin"]').text()).toBe('Users')
  await wrapper.get('[data-test="app-menu-trigger"]').trigger('keydown', { key: 'Escape' })
  expect(wrapper.find('[data-test="app-menu-panel"]').exists()).toBe(false)
  expect(document.activeElement).toBe(trigger.element)
  wrapper.unmount()
})

it('closes on outside pointer and on auth changes without retaining a prior username', async () => {
  const wrapper = mount(AppMenu, { props: { user: admin, canAdmin: true }, attachTo: document.body, global: { stubs: { RouterLink: { template: '<a><slot /></a>' } } } })
  await wrapper.get('[data-test="app-menu-trigger"]').trigger('click')
  document.dispatchEvent(new Event('pointerdown'))
  await flushPromises()
  expect(wrapper.find('[data-test="app-menu-panel"]').exists()).toBe(false)
  await wrapper.get('[data-test="app-menu-trigger"]').trigger('click')
  await wrapper.setProps({ user: null, canAdmin: false })
  expect(wrapper.find('[data-test="app-menu-panel"]').exists()).toBe(false)
  await wrapper.get('[data-test="app-menu-trigger"]').trigger('click')
  expect(wrapper.text()).not.toContain('alice')
  expect(wrapper.find('router-link-stub[to="/admin"]').exists()).toBe(false)
  expect(wrapper.get('select[aria-label="Theme"]')).toBeTruthy()
  wrapper.unmount()
})

it('emits sign out and only renders the Users route when authorized', async () => {
  const signOut = vi.fn()
  const wrapper = mount(AppMenu, { props: { user: admin, canAdmin: true, onSignOut: signOut } })
  await wrapper.get('[data-test="app-menu-trigger"]').trigger('click')
  await wrapper.get('[data-test="app-menu-signout"]').trigger('click')
  expect(signOut).toHaveBeenCalledOnce()
  await wrapper.setProps({ user: { ...admin, isAdmin: false }, canAdmin: false })
  await wrapper.get('[data-test="app-menu-trigger"]').trigger('click')
  expect(wrapper.find('[data-test="app-menu-goal"]').exists()).toBe(true)
  expect(wrapper.find('router-link-stub[to="/admin"]').exists()).toBe(false)
  wrapper.unmount()
})
