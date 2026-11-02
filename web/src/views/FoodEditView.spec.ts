// The food editor starts from the food's own manufacturer (id and name), so saving keeps it,
// even when that manufacturer is archived and no longer shows in manufacturer search.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { h, type Component } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { ApiError } from '@/api/client'
import type { FoodInput, FoodView } from '@/api/types'
import { useToasts } from '@/composables/useToasts'
import FoodEditView from './FoodEditView.vue'

const api = vi.hoisted(() => ({
  getFood: vi.fn(),
  updateFood: vi.fn(),
  archiveFood: vi.fn(),
  searchManufacturers: vi.fn(),
}))

vi.mock('@/api/client', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/api/client')>()
  return { ...original, ...api }
})

const kefir: FoodView = {
  id: 12, name: 'Kefir 2.5%', manufacturerId: 4, manufacturerName: 'Prostokvashino', isFavorite: false,
  basis: 'Per100g', kcal: 53, protein: 2.9, fat: 2.5, carbs: 4, standardPortionGrams: null, portions: [],
  source: 'Manual', isArchived: false,
}

let wrapper: VueWrapper
let router: Router
/** Lets the next screen's on-demand part finish loading; used by the slow-destination test. */
let releaseNext: (() => void) | null = null
/** A second screen that loads on demand, for a leave that is accepted while another is pending. */
let releaseSecond: (() => void) | null = null

async function open(food: FoodView): Promise<void> {
  api.getFood.mockResolvedValue(food)
  api.updateFood.mockImplementation(async (_id: number, input: FoodInput) => ({ ...food, kcal: input.kcal ?? food.kcal }))
  const Stub: Component = { render: () => h('p', 'day screen') }
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'today', component: Stub },
      { path: '/food/:id', name: 'food', component: FoodEditView },
      // The real app loads screens on demand, so a leave can take a moment to finish.
      { path: '/next', name: 'next', component: () => new Promise<Component>((resolve) => { releaseNext = () => resolve(Stub) }) },
      { path: '/second', name: 'second', component: () => new Promise<Component>((resolve) => { releaseSecond = () => resolve(Stub) }) },
      // A screen that cannot be loaded: the leave fails and this editor stays.
      { path: '/broken', name: 'broken', component: async () => { throw new Error('The screen could not be loaded.') } },
    ],
  })
  // A real entry behind the food screen, so browser Back is a history step.
  await router.push({ name: 'today' })
  await router.push({ name: 'food', params: { id: food.id } })
  await router.isReady()
  wrapper = mount(RouterView, { global: { plugins: [router] } })
  await flushPromises()
}

/** Browser or system Back: a real history step. */
async function historyBack(current: Router): Promise<void> {
  current.back()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await flushPromises()
}

const toastMessages = (): string[] => useToasts().toasts.map((toast) => toast.message)

describe('FoodEditView manufacturer', () => {
  beforeEach(() => {
    const { dismiss, toasts } = useToasts()
    toasts.slice().forEach((toast) => dismiss(toast.id))
  })

  afterEach(() => {
    wrapper?.unmount()
    vi.clearAllMocks()
  })

  it('prefills the manufacturer from the food and keeps it on save', async () => {
    await open(kefir)

    expect((wrapper.find('#manufacturer').element as HTMLInputElement).value).toBe('Prostokvashino')
    expect(api.searchManufacturers).not.toHaveBeenCalled()
    expect(wrapper.find('[data-test="food-save"]').element.hasAttribute('disabled')).toBe(false)

    await wrapper.find('[data-test="food-kcal"]').setValue('55')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(api.updateFood).toHaveBeenCalledOnce()
    expect(api.updateFood.mock.calls[0][1]).toMatchObject({ manufacturerId: 4, kcal: 55 })
  })

  it('leaves the manufacturer empty for a food without one', async () => {
    await open({ ...kefir, manufacturerId: null, manufacturerName: null })

    expect((wrapper.find('#manufacturer').element as HTMLInputElement).value).toBe('')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(api.updateFood.mock.calls[0][1]).toMatchObject({ manufacturerId: null })
  })

  it('asks before leaving while the update is still running', async () => {
    await open(kefir)
    api.updateFood.mockImplementation(() => new Promise(() => {}))
    await wrapper.find('[data-test="food-kcal"]').setValue('55')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.find('[data-test="save-status"]').text()).toContain('Saving')

    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await historyBack(router)
    expect(confirm).toHaveBeenCalledOnce()
    expect(router.currentRoute.value.name).toBe('food')
  })

  it('asks before leaving while the update is uncertain', async () => {
    await open(kefir)
    api.updateFood.mockRejectedValue(new ApiError('unreachable', 'The server cannot be reached.'))
    await wrapper.find('[data-test="food-kcal"]').setValue('55')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.find('[data-test="save-status"]').text()).toContain('Not sure it saved')

    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await historyBack(router)
    expect(confirm).toHaveBeenCalledOnce()
    expect(router.currentRoute.value.name).toBe('food')
  })

  it('does not toast or navigate when the save ends while the next screen is still loading', async () => {
    await open(kefir)
    let answer: (updated: FoodView) => void = () => {}
    api.updateFood.mockImplementation(() => new Promise<FoodView>((resolve) => {
      answer = resolve
    }))
    await wrapper.find('[data-test="food-kcal"]').setValue('55')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.find('[data-test="save-status"]').text()).toContain('Saving')
    vi.spyOn(window, 'confirm').mockReturnValue(true)

    void router.push({ name: 'next' })
    await flushPromises()
    // The next screen is still loading, so the editor is still the current route.
    expect(router.currentRoute.value.name).toBe('food')

    answer({ ...kefir, kcal: 55 })
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('food')
    expect(toastMessages()).not.toContain('Food saved. Logged entries keep their values.')

    releaseNext?.()
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('next')
  })

  it('does not toast or navigate when the delete ends after the screen was left', async () => {
    await open(kefir)
    let answer: () => void = () => {}
    api.archiveFood.mockImplementation(() => new Promise<void>((resolve) => {
      answer = resolve
    }))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await wrapper.find('[data-test="food-archive"]').trigger('click')
    await flushPromises()

    await historyBack(router)
    expect(router.currentRoute.value.name).toBe('today')

    answer()
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('today')
    expect(toastMessages()).not.toContain('Food deleted')
  })

  it('does not toast or navigate when the delete ends while the next screen is still loading', async () => {
    await open(kefir)
    let answer: () => void = () => {}
    api.archiveFood.mockImplementation(() => new Promise<void>((resolve) => {
      answer = resolve
    }))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await wrapper.find('[data-test="food-archive"]').trigger('click')
    await flushPromises()

    void router.push({ name: 'next' })
    await flushPromises()
    // The next screen is still loading, so the editor is still the current route.
    expect(router.currentRoute.value.name).toBe('food')

    answer()
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('food')
    expect(toastMessages()).not.toContain('Food deleted')

    releaseNext?.()
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('next')
  })

  it('does nothing when Save is pressed while the accepted leave is still loading', async () => {
    // Round-3 reproduction: after a confirmed leave the editor stays up until the next screen is
    // loaded. Save must not work there, or the save would cancel the leave.
    await open(kefir)
    let answer: (updated: FoodView) => void = () => {}
    api.updateFood.mockImplementation(() => new Promise<FoodView>((resolve) => {
      answer = resolve
    }))
    await wrapper.find('[data-test="food-kcal"]').setValue('55')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    vi.spyOn(window, 'confirm').mockReturnValue(true)

    void router.push({ name: 'next' })
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('food')

    expect(wrapper.find('[data-test="food-save"]').element.hasAttribute('disabled')).toBe(true)
    expect(wrapper.find('[data-test="food-archive"]').element.hasAttribute('disabled')).toBe(true)
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(api.updateFood).toHaveBeenCalledOnce()

    answer({ ...kefir, kcal: 55 })
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('food')
    expect(toastMessages()).not.toContain('Food saved. Logged entries keep their values.')

    releaseNext?.()
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('next')
  })

  it('keeps its silence when an older leave fails while a newer one is loading', async () => {
    // Two leaves in a row: the first screen resolves late and that navigation ends as a failure.
    // It belongs to the first leave, so it must not let the editor act while the second is pending.
    await open(kefir)
    let answer: () => void = () => {}
    api.archiveFood.mockImplementation(() => new Promise<void>((resolve) => {
      answer = resolve
    }))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await wrapper.find('[data-test="food-archive"]').trigger('click')
    await flushPromises()

    void router.push({ name: 'next' })
    await flushPromises()
    void router.push({ name: 'second' })
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('food')

    releaseNext?.()
    await flushPromises()
    answer()
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('food')
    expect(toastMessages()).not.toContain('Food deleted')

    releaseSecond?.()
  })

  it('lets the editor save again when the leave is cancelled', async () => {
    await open(kefir)
    const answers: ((updated: FoodView) => void)[] = []
    api.updateFood.mockImplementation(() => new Promise<FoodView>((resolve) => {
      answers.push(resolve)
    }))
    await wrapper.find('[data-test="food-kcal"]').setValue('55')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    vi.spyOn(window, 'confirm').mockReturnValue(true)

    // The next screen cannot be loaded, so the editor stays and must still be usable.
    void router.push({ name: 'broken' }).catch(() => {})
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('food')

    answers[0]({ ...kefir, kcal: 55 })
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('food')
    expect(toastMessages()).not.toContain('Food saved. Logged entries keep their values.')

    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(api.updateFood).toHaveBeenCalledTimes(2)
    answers[1]({ ...kefir, kcal: 55 })
    await flushPromises()
    expect(toastMessages()).toContain('Food saved. Logged entries keep their values.')
  })
})
