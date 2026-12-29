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
  it('keeps + Add as the main part, with the quick entry button after it', async () => {
    const { wrapper: w } = await mountButton()

    const main = w.find('[data-test="add-button"]')
    expect(main.text()).toBe('+ Add')
    expect(main.attributes('href')).toBe('/add?date=2026-11-02')
    const links = w.findAll('a').map((a) => a.attributes('data-test'))
    expect(links).toEqual(['add-button', 'quick-entry-button'])
    expect(w.find('[role="menu"]').exists()).toBe(false)
  })

  it('opens the quick entry form with one tap', async () => {
    const { router, wrapper: w } = await mountButton()
    const quick = w.find('[data-test="quick-entry-button"]')
    expect(quick.attributes('aria-label')).toBe('Quick entry')
    expect(quick.attributes('title')).toBe('Quick entry')
    expect(quick.attributes('href')).toBe('/quick?date=2026-11-02')

    await quick.trigger('click')
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(router.currentRoute.value.name).toBe('quick')
    expect(router.currentRoute.value.query.date).toBe('2026-11-02')
  })
})
