import { afterEach, describe, expect, it } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import { mount, type VueWrapper } from '@vue/test-utils'
import SplitAddButton from './SplitAddButton.vue'

let wrapper: VueWrapper | null = null

async function mountButton() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<p />' } },
      { path: '/add', name: 'add', component: { template: '<p />' } },
      { path: '/quick', name: 'quick', component: { template: '<p />' } },
    ],
  })
  await router.push('/')
  await router.isReady()
  wrapper = mount(SplitAddButton, {
    props: { to: { name: 'add', query: { date: '2026-11-02' } }, quickTo: { name: 'quick', query: { date: '2026-11-02' } } },
    global: { plugins: [router] },
    attachTo: document.body,
  })
  return { router, wrapper }
}

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
})

describe('SplitAddButton', () => {
  it('keeps + Add as the main part and starts with the menu closed', async () => {
    const { wrapper: w } = await mountButton()

    const main = w.find('[data-test="add-button"]')
    expect(main.text()).toBe('+ Add')
    expect(main.attributes('href')).toBe('/add?date=2026-11-02')
    expect(w.find('[data-test="add-menu"]').exists()).toBe(false)
    expect(w.find('[data-test="add-menu-toggle"]').attributes('aria-expanded')).toBe('false')
  })

  it('opens a menu with the quick entry item from the dropdown part', async () => {
    const { wrapper: w } = await mountButton()

    await w.find('[data-test="add-menu-toggle"]').trigger('click')

    expect(w.find('[data-test="add-menu-toggle"]').attributes('aria-expanded')).toBe('true')
    const item = w.find('[data-test="quick-entry-item"]')
    expect(item.text()).toBe('Quick entry (kcal only)')
    expect(item.attributes('href')).toBe('/quick?date=2026-11-02')
  })

  it('goes to the quick entry form and closes when the item is chosen', async () => {
    const { router, wrapper: w } = await mountButton()
    await w.find('[data-test="add-menu-toggle"]').trigger('click')

    await w.find('[data-test="quick-entry-item"]').trigger('click')
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(router.currentRoute.value.name).toBe('quick')
    expect(router.currentRoute.value.query.date).toBe('2026-11-02')
    expect(w.find('[data-test="add-menu"]').exists()).toBe(false)
  })

  it('closes on Escape, on a second tap of the toggle and on a tap outside', async () => {
    const { wrapper: w } = await mountButton()
    const toggle = w.find('[data-test="add-menu-toggle"]')

    await toggle.trigger('click')
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await w.vm.$nextTick()
    expect(w.find('[data-test="add-menu"]').exists()).toBe(false)

    await toggle.trigger('click')
    await toggle.trigger('click')
    expect(w.find('[data-test="add-menu"]').exists()).toBe(false)

    await toggle.trigger('click')
    document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await w.vm.$nextTick()
    expect(w.find('[data-test="add-menu"]').exists()).toBe(false)
  })
})
