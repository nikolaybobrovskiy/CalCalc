// The food editor starts from the food's own manufacturer (id and name), so saving keeps it,
// even when that manufacturer is archived and no longer shows in manufacturer search.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, h, watch, type Component } from 'vue'
import { createMemoryHistory, createRouter, isNavigationFailure, RouterView, type Router } from 'vue-router'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { ApiError } from '@/api/client'
import type { FoodInput, FoodView } from '@/api/types'
import { useToasts } from '@/composables/useToasts'
import { appSync } from '@/data/appSync'
import { RETIRED_NOTICE } from '@/lib/leaveWarning'
import FoodEditView from './FoodEditView.vue'

const api = vi.hoisted(() => ({
  getFood: vi.fn(),
  updateFood: vi.fn(),
  archiveFood: vi.fn(),
  searchManufacturers: vi.fn(),
}))

vi.mock('@/data/repo', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/data/repo')>()
  return { ...original, ...api }
})

const kefir: FoodView = {
  id: '12', name: 'Kefir 2.5%', manufacturerId: '4', manufacturerName: 'Prostokvashino', isFavorite: false,
  basis: 'Per100g', kcal: 53, protein: 2.9, fat: 2.5, carbs: 4, standardPortionGrams: null, portions: [],
  source: 'Manual', isArchived: false,
}

let wrapper: VueWrapper
let router: Router
/** Lets the next screen's on-demand part finish loading; used by the slow-destination test. */
let releaseNext: (() => void) | null = null
/** One entry per load of the next screen, oldest first, so each navigation can end on its own. */
let nextLoads: (() => void)[] = []
/** A second screen that loads on demand, for a leave that is accepted while another is pending. */
let releaseSecond: (() => void) | null = null

async function open(food: FoodView): Promise<void> {
  nextLoads = []
  api.getFood.mockResolvedValue(food)
  api.updateFood.mockImplementation(async (_id: number, input: FoodInput) => ({ ...food, kcal: input.kcal ?? food.kcal }))
  const Stub: Component = { render: () => h('p', 'day screen') }
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'today', component: Stub },
      { path: '/food/:id', name: 'food', component: FoodEditView },
      // The real app loads screens on demand, so a leave can take a moment to finish.
      {
        path: '/next',
        name: 'next',
        component: () => new Promise<Component>((resolve) => {
          releaseNext = () => resolve(Stub)
          nextLoads.push(releaseNext)
        }),
      },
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
    expect(api.updateFood.mock.calls[0][1]).toMatchObject({ manufacturerId: '4', kcal: 55 })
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

  it('shows the retired notice and keeps Save disabled when the leave fails', async () => {
    await open(kefir)
    const answers: ((updated: FoodView) => void)[] = []
    api.updateFood.mockImplementation(() => new Promise<FoodView>((resolve) => {
      answers.push(resolve)
    }))
    await wrapper.find('[data-test="food-kcal"]').setValue('55')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    vi.spyOn(window, 'confirm').mockReturnValue(true)

    // The next screen cannot be loaded, so the editor stays, closed for good.
    void router.push({ name: 'broken' }).catch(() => {})
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('food')
    expect(wrapper.find('[data-test="retired-notice"]').text()).toContain(RETIRED_NOTICE)
    expect(wrapper.find('[data-test="retired-reload"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="food-save"]').element.hasAttribute('disabled')).toBe(true)
    expect(wrapper.find('[data-test="food-archive"]').element.hasAttribute('disabled')).toBe(true)
    expect(wrapper.find('fieldset').element.hasAttribute('disabled')).toBe(true)

    answers[0]({ ...kefir, kcal: 55 })
    await flushPromises()
    await wrapper.find('form').trigger('submit')
    await wrapper.find('[data-test="food-archive"]').trigger('click')
    await flushPromises()
    expect(api.updateFood).toHaveBeenCalledOnce()
    expect(api.archiveFood).not.toHaveBeenCalled()
    expect(router.currentRoute.value.name).toBe('food')
    expect(toastMessages()).not.toContain('Food saved. Logged entries keep their values.')
    expect(wrapper.find('[data-test="food-save"]').element.hasAttribute('disabled')).toBe(true)
  })

  it('keeps the screen closed when two leaves go to the same screen and the older one fails, with a delete running (same-URL leaves)', async () => {
    // The round-4 reproduction for the food editor: before the fix the older navigation's failure
    // gave the editor back while the newer leave was still loading, so the delete toasted and navigated.
    await open(kefir)
    let answer: () => void = () => {}
    api.archiveFood.mockImplementation(() => new Promise<void>((resolve) => {
      answer = resolve
    }))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await wrapper.find('[data-test="food-archive"]').trigger('click')
    await flushPromises()

    const older = router.push({ name: 'next' })
    await flushPromises()
    const newer = router.push({ name: 'next' })
    await flushPromises()
    expect(nextLoads).toHaveLength(2)

    nextLoads[0]()
    expect(isNavigationFailure(await older)).toBe(true)
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('food')
    expect(wrapper.find('[data-test="food-save"]').element.hasAttribute('disabled')).toBe(true)

    answer()
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('food')
    expect(toastMessages()).toEqual([])
    expect(api.updateFood).not.toHaveBeenCalled()
    expect(api.archiveFood).toHaveBeenCalledOnce()

    nextLoads[1]()
    await newer
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('next')
    expect(toastMessages()).toEqual([])
  })

  it('keeps the screen closed when two leaves go to the same screen and the older one fails, with a save running (same-URL leaves)', async () => {
    await open(kefir)
    const answers: ((updated: FoodView) => void)[] = []
    api.updateFood.mockImplementation(() => new Promise<FoodView>((resolve) => {
      answers.push(resolve)
    }))
    await wrapper.find('[data-test="food-kcal"]').setValue('55')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)

    const older = router.push({ name: 'next' })
    await flushPromises()
    const newer = router.push({ name: 'next' })
    await flushPromises()
    // The second leave asks nothing: the form was already closed by the first one.
    expect(confirm).toHaveBeenCalledOnce()

    nextLoads[0]()
    expect(isNavigationFailure(await older)).toBe(true)
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('food')
    expect(wrapper.find('[data-test="food-save"]').element.hasAttribute('disabled')).toBe(true)
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    answers[0]({ ...kefir, kcal: 55 })
    await flushPromises()
    expect(api.updateFood).toHaveBeenCalledOnce()
    expect(router.currentRoute.value.name).toBe('food')
    expect(toastMessages()).toEqual([])

    nextLoads[1]()
    await newer
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('next')
    expect(toastMessages()).toEqual([])
  })

  it('lets the leave win when it is accepted just as the save finishes', async () => {
    // The save's answer reaches this screen a few promise steps after useSave lets it through. A
    // leave accepted in that moment retires the screen; from then on the save must not toast or go
    // Back over the chosen screen. The leave is tried at each step.
    for (let steps = 0; steps <= 8; steps++) {
      if (steps > 0) {
        wrapper.unmount()
      }
      await open(kefir)
      const answers: ((updated: FoodView) => void)[] = []
      api.updateFood.mockImplementation(() => new Promise<FoodView>((resolve) => {
        answers.push(resolve)
      }))
      await wrapper.find('[data-test="food-kcal"]').setValue('55')
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      expect(answers).toHaveLength(1)

      // Records, in order, when the screen retires and every toast or navigation it starts.
      const log: string[] = []
      const view = wrapper.findComponent(FoodEditView).vm as unknown as { retired: boolean }
      const scope = effectScope()
      scope.run(() => {
        watch(() => view.retired, (now) => { if (now) log.push('retired') }, { flush: 'sync' })
        watch(() => toastMessages().length, (now, before) => { if (now > before) log.push('toast') }, { flush: 'sync' })
      })
      const realPush = router.push.bind(router)
      const realBack = router.back.bind(router)
      const realReplace = router.replace.bind(router)
      vi.spyOn(router, 'back').mockImplementation(() => {
        log.push('navigate')
        realBack()
      })
      vi.spyOn(router, 'replace').mockImplementation((to) => {
        log.push('navigate')
        return realReplace(to)
      })

      answers[0]({ ...kefir, kcal: 55 })
      for (let i = 0; i < steps; i++) {
        await Promise.resolve()
      }
      const leave = realPush({ name: 'next' })
      await flushPromises()
      nextLoads.forEach((load) => load())
      await leave
      await new Promise((resolve) => setTimeout(resolve, 0))
      await flushPromises()
      scope.stop()

      expect(log, `leave after ${steps} promise steps`).toContain('retired')
      expect(log.slice(log.indexOf('retired') + 1), `leave after ${steps} promise steps: ${log.join(', ')}`).toEqual([])
    }
  })

  it('loads nothing more after a failed leave, even with the load error on screen', async () => {
    api.getFood.mockRejectedValueOnce(new ApiError('unreachable', 'The server cannot be reached.'))
    await open(kefir)
    expect(wrapper.text()).toContain('Server unreachable.')

    void router.push({ name: 'broken' }).catch(() => {})
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('food')
    expect(wrapper.find('[data-test="retired-notice"]').exists()).toBe(true)
    const loadRetry = wrapper.find('.error-text button')
    expect(loadRetry.element.hasAttribute('disabled')).toBe(true)

    await loadRetry.trigger('click')
    await flushPromises()
    expect(api.getFood).toHaveBeenCalledOnce()
  })
})

describe('FoodEditView barcode', () => {
  const withCode: FoodView = { ...kefir, barcode: '4600605012345' }

  beforeEach(() => {
    const { dismiss, toasts } = useToasts()
    toasts.slice().forEach((toast) => dismiss(toast.id))
  })

  afterEach(() => {
    wrapper?.unmount()
    appSync.state.rejected = []
    vi.clearAllMocks()
  })

  it('shows the barcode and saves an edited one', async () => {
    await open(withCode)
    const field = wrapper.find('[data-test="food-barcode"]')
    expect((field.element as HTMLInputElement).value).toBe('4600605012345')
    expect(field.attributes('inputmode')).toBe('numeric')

    await field.setValue('4607001771234')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(api.updateFood.mock.calls[0][1]).toMatchObject({ barcode: '4607001771234' })
  })

  it('clears the barcode with an empty field', async () => {
    await open(withCode)

    await wrapper.find('[data-test="food-barcode"]').setValue('')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(api.updateFood.mock.calls[0][1]).toMatchObject({ barcode: null })
  })

  it('shows the barcode error under the field', async () => {
    api.updateFood.mockRejectedValueOnce(new ApiError('validation', 'One or more validation errors occurred.', 400, {
      barcode: ["Barcode check digit doesn't match: check the digits"],
    }))
    await open(withCode)

    await wrapper.find('[data-test="food-barcode"]').setValue('4600605012346')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(wrapper.find('[data-test="food-barcode-error"]').text()).toBe("Barcode check digit doesn't match: check the digits")
  })

  it('shows a rejected change\'s barcode error under the field (Fix)', async () => {
    appSync.state.rejected = [{
      opId: 'op-1', itemKey: `food:${withCode.id}`, name: 'Kefir 2.5%', type: 'UpsertFood', date: null, kind: null,
      errors: { 'food.barcode': ['Kefir 1% · Prostokvashino already has this barcode'] },
    }]
    await open(withCode)

    expect(wrapper.find('[data-test="food-barcode-error"]').text()).toBe('Kefir 1% · Prostokvashino already has this barcode')
  })
})
