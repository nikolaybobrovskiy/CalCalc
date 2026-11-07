// The entry editor asks before leaving while its update is running or uncertain, and an answer
// that arrives after the screen is gone changes nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, h, watch, type Component } from 'vue'
import { createMemoryHistory, createRouter, isNavigationFailure, RouterView, type Router } from 'vue-router'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { ApiError } from '@/api/client'
import type { DayView, EntryUpdate, EntryView, FoodView } from '@/api/types'
import { useToasts } from '@/composables/useToasts'
import { RETIRED_NOTICE } from '@/lib/leaveWarning'
import EntryEditView from './EntryEditView.vue'

const api = vi.hoisted(() => ({
  getDay: vi.fn(),
  getFood: vi.fn(),
  updateEntry: vi.fn(),
  deleteEntry: vi.fn(),
}))

vi.mock('@/data/repo', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/data/repo')>()
  return { ...original, ...api }
})

const DATE = '2026-10-28'

const entry: EntryView = {
  id: 'e1', date: DATE, foodId: '12', foodName: 'Yogurt', manufacturerName: null,
  grams: 100, portionFraction: null, kcal: 60, protein: 5, fat: 3.2, carbs: 4, kcalPerPortion: null, proteinPerPortion: null, fatPerPortion: null, carbsPerPortion: null, kcalPer100g: null, proteinPer100g: null, fatPer100g: null, carbsPer100g: null,
}

const food: FoodView = {
  id: '12', name: 'Yogurt', manufacturerId: null, manufacturerName: null, isFavorite: false,
  basis: 'Per100g', kcal: 60, protein: 5, fat: 3.2, carbs: 4, standardPortionGrams: null, portions: [],
  source: 'Manual', isArchived: false,
}

const Stub: Component = { render: () => h('p', 'day screen') }

let router: Router
let wrapper: VueWrapper
/** Lets the next screen's on-demand part finish loading; used by the slow-destination test. */
let releaseNext: (() => void) | null = null
/** One entry per load of the next screen, oldest first, so each navigation can end on its own. */
let nextLoads: (() => void)[] = []
/** A second screen that loads on demand, for a leave that is accepted while another is pending. */
let releaseSecond: (() => void) | null = null

async function open(): Promise<void> {
  nextLoads = []
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'today', component: Stub },
      { path: '/entry/:id', name: 'entry', component: EntryEditView },
      { path: '/food/:id', name: 'food', component: Stub },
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
  await router.push({ name: 'today' })
  await router.push({ name: 'entry', params: { id: entry.id }, query: { date: DATE } })
  await router.isReady()
  wrapper = mount(RouterView, { global: { plugins: [router] }, attachTo: document.body })
  await flushPromises()
}

async function save(grams: string): Promise<void> {
  await wrapper.find('[data-test="amount-grams"]').setValue(grams)
  await wrapper.find('form').trigger('submit')
  await flushPromises()
}

/** Browser or system Back: a real history step. */
async function historyBack(): Promise<void> {
  router.back()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await flushPromises()
}

const toastMessages = (): string[] => useToasts().toasts.map((toast) => toast.message)

describe('EntryEditView leaving and late answers', () => {
  beforeEach(() => {
    const day: DayView = { date: DATE, totals: { kcal: 60, protein: 5, fat: 3.2, carbs: 4 }, entries: [entry] }
    api.getDay.mockResolvedValue(day)
    api.getFood.mockResolvedValue(food)
    const { dismiss, toasts } = useToasts()
    toasts.slice().forEach((toast) => dismiss(toast.id))
  })

  afterEach(() => {
    wrapper?.unmount()
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  it('fetches the entry again when the cached copy comes from an older app version', async () => {
    // An entry cached before the snapshot fields existed has them undefined, not null.
    const old: Record<string, unknown> = { ...entry }
    for (const key of ['kcalPer100g', 'proteinPer100g', 'fatPer100g', 'carbsPer100g', 'kcalPerPortion', 'proteinPerPortion', 'fatPerPortion', 'carbsPerPortion']) {
      delete old[key]
    }
    window.history.replaceState({ calcalcUserId: '00000000-0000-4000-8000-000000000099', entry: JSON.stringify(old) }, '')
    try {
      await open()
      expect(api.getDay).toHaveBeenCalled()
      expect(wrapper.text()).not.toContain('NaN')
    } finally {
      window.history.replaceState(null, '')
    }
  })

  it('asks before leaving while the update is still running', async () => {
    api.updateEntry.mockImplementation(() => new Promise(() => {}))
    await open()
    await save('120')
    expect(wrapper.find('[data-test="save-status"]').text()).toContain('Saving')

    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await historyBack()
    expect(confirm).toHaveBeenCalledOnce()
    expect(router.currentRoute.value.name).toBe('entry')
  })

  it('asks before leaving while the update is uncertain', async () => {
    api.updateEntry.mockRejectedValue(new ApiError('unreachable', 'The server cannot be reached.'))
    await open()
    await save('120')
    expect(wrapper.find('[data-test="save-status"]').text()).toContain('Not sure it saved')

    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await historyBack()
    expect(confirm).toHaveBeenCalledOnce()
    expect(router.currentRoute.value.name).toBe('entry')
  })

  it('does not toast or navigate when the update ends after the screen was left', async () => {
    let answer: (updated: EntryView) => void = () => {}
    api.updateEntry.mockImplementation((_id: string, body: EntryUpdate) => new Promise<EntryView>((resolve) => {
      answer = () => resolve({ ...entry, grams: body.grams ?? entry.grams })
    }))
    await open()
    await save('120')
    vi.spyOn(window, 'confirm').mockReturnValue(true)

    await historyBack()
    expect(router.currentRoute.value.name).toBe('today')

    answer({ ...entry, grams: 120 })
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('today')
    expect(toastMessages()).not.toContain('Entry saved')
  })

  it('does not toast or navigate when the update ends while the next screen is still loading', async () => {
    let answer: (updated: EntryView) => void = () => {}
    api.updateEntry.mockImplementation((_id: string, body: EntryUpdate) => new Promise<EntryView>((resolve) => {
      answer = () => resolve({ ...entry, grams: body.grams ?? entry.grams })
    }))
    await open()
    await save('120')
    vi.spyOn(window, 'confirm').mockReturnValue(true)

    void router.push({ name: 'next' })
    await flushPromises()
    // The next screen is still loading, so the editor is still the current route.
    expect(router.currentRoute.value.name).toBe('entry')

    answer({ ...entry, grams: 120 })
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('entry')
    expect(toastMessages()).not.toContain('Entry saved')

    releaseNext?.()
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('next')
  })

  it('does not toast or navigate when the delete ends after the screen was left', async () => {
    let answer: () => void = () => {}
    api.deleteEntry.mockImplementation(() => new Promise<void>((resolve) => {
      answer = resolve
    }))
    await open()
    await wrapper.find('[data-test="entry-delete"]').trigger('click')
    await flushPromises()

    await historyBack()
    expect(router.currentRoute.value.name).toBe('today')

    answer()
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('today')
    expect(toastMessages()).not.toContain(`Deleted ${entry.foodName}`)
  })

  it('does not toast or navigate when the delete ends while the next screen is still loading', async () => {
    let answer: () => void = () => {}
    api.deleteEntry.mockImplementation(() => new Promise<void>((resolve) => {
      answer = resolve
    }))
    await open()
    await wrapper.find('[data-test="entry-delete"]').trigger('click')
    await flushPromises()

    void router.push({ name: 'next' })
    await flushPromises()
    // The next screen is still loading, so the editor is still the current route.
    expect(router.currentRoute.value.name).toBe('entry')

    answer()
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('entry')
    expect(toastMessages()).not.toContain(`Deleted ${entry.foodName}`)

    releaseNext?.()
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('next')
  })

  it('does nothing when Save is pressed while the accepted leave is still loading', async () => {
    // Round-3 reproduction: after a confirmed leave the editor stays up until the next screen is
    // loaded. Save and the amount must not work there, or the save would cancel the leave.
    const answers: ((updated: EntryView) => void)[] = []
    api.updateEntry.mockImplementation(() => new Promise<EntryView>((resolve) => {
      answers.push(resolve)
    }))
    await open()
    await save('120')
    vi.spyOn(window, 'confirm').mockReturnValue(true)

    void router.push({ name: 'next' })
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('entry')

    expect(wrapper.find('[data-test="amount-save"]').element.hasAttribute('disabled')).toBe(true)
    expect(wrapper.find('[data-test="amount-grams"]').element.hasAttribute('disabled')).toBe(true)
    expect(wrapper.find('[data-test="entry-date"]').element.hasAttribute('disabled')).toBe(true)
    expect(wrapper.find('[data-test="entry-delete"]').element.hasAttribute('disabled')).toBe(true)
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(api.updateEntry).toHaveBeenCalledOnce()

    answers[0]({ ...entry, grams: 120 })
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('entry')
    expect(toastMessages()).not.toContain('Entry saved')

    releaseNext?.()
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('next')
  })

  it('keeps its silence when an older leave fails while a newer one is loading', async () => {
    // Two leaves in a row: the first screen resolves late and the navigation ends as a failure.
    // That failure belongs to the first leave, so it must not make the editor act on a form that
    // the second leave is taking away.
    let answerDelete: () => void = () => {}
    api.deleteEntry.mockImplementation(() => new Promise<void>((resolve) => {
      answerDelete = resolve
    }))
    await open()
    await wrapper.find('[data-test="entry-delete"]').trigger('click')
    await flushPromises()

    void router.push({ name: 'next' })
    await flushPromises()
    void router.push({ name: 'second' })
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('entry')

    releaseNext?.()
    await flushPromises()
    answerDelete()
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('entry')
    expect(toastMessages()).not.toContain(`Deleted ${entry.foodName}`)

    releaseSecond?.()
  })

  it('shows the retired notice and keeps Save disabled when the leave fails', async () => {
    const answers: ((updated: EntryView) => void)[] = []
    api.updateEntry.mockImplementation(() => new Promise<EntryView>((resolve) => {
      answers.push(resolve)
    }))
    await open()
    await save('120')
    vi.spyOn(window, 'confirm').mockReturnValue(true)

    // The next screen cannot be loaded, so the editor stays, closed for good.
    void router.push({ name: 'broken' }).catch(() => {})
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('entry')
    expect(wrapper.find('[data-test="retired-notice"]').text()).toContain(RETIRED_NOTICE)
    expect(wrapper.find('[data-test="retired-reload"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="amount-save"]').element.hasAttribute('disabled')).toBe(true)
    expect(wrapper.find('[data-test="entry-delete"]').element.hasAttribute('disabled')).toBe(true)

    answers[0]({ ...entry, grams: 120 })
    await flushPromises()
    await wrapper.find('form').trigger('submit')
    await wrapper.find('[data-test="entry-delete"]').trigger('click')
    await flushPromises()
    expect(api.updateEntry).toHaveBeenCalledOnce()
    expect(api.deleteEntry).not.toHaveBeenCalled()
    expect(router.currentRoute.value.name).toBe('entry')
    expect(toastMessages()).not.toContain('Entry saved')
    expect(wrapper.find('[data-test="amount-save"]').element.hasAttribute('disabled')).toBe(true)
  })

  it('keeps the screen closed when two leaves go to the same screen and the older one fails, with a delete running (same-URL leaves)', async () => {
    // The round-4 reproduction: before the fix the older navigation's failure gave the editor back
    // while the newer leave was still loading, so the delete answered with "Deleted Yogurt" and a
    // navigation to the day.
    let answerDelete: () => void = () => {}
    api.deleteEntry.mockImplementation(() => new Promise<void>((resolve) => {
      answerDelete = resolve
    }))
    await open()
    await wrapper.find('[data-test="entry-delete"]').trigger('click')
    await flushPromises()

    const older = router.push({ name: 'next' })
    await flushPromises()
    const newer = router.push({ name: 'next' })
    await flushPromises()
    expect(nextLoads).toHaveLength(2)

    nextLoads[0]()
    expect(isNavigationFailure(await older)).toBe(true)
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('entry')
    expect(wrapper.find('[data-test="amount-save"]').element.hasAttribute('disabled')).toBe(true)
    expect(wrapper.find('[data-test="entry-delete"]').element.hasAttribute('disabled')).toBe(true)

    answerDelete()
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('entry')
    expect(toastMessages()).toEqual([])
    expect(api.updateEntry).not.toHaveBeenCalled()
    expect(api.deleteEntry).toHaveBeenCalledOnce()

    nextLoads[1]()
    await newer
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('next')
    expect(toastMessages()).toEqual([])
  })

  it('lets the leave win when it is accepted just as the update finishes', async () => {
    // The update's answer reaches this screen a few promise steps after useSave lets it through. A
    // leave accepted in that moment retires the screen; from then on the update must not toast or go
    // Back over the chosen screen. The leave is tried at each step.
    for (let steps = 0; steps <= 8; steps++) {
      if (steps > 0) {
        wrapper.unmount()
      }
      const answers: ((updated: EntryView) => void)[] = []
      api.updateEntry.mockImplementation(() => new Promise<EntryView>((resolve) => {
        answers.push(resolve)
      }))
      await open()
      await save('120')
      expect(answers).toHaveLength(1)

      // Records, in order, when the screen retires and every toast or navigation it starts.
      const log: string[] = []
      const view = wrapper.findComponent(EntryEditView).vm as unknown as { retired: boolean }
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

      answers[0]({ ...entry, grams: 120 })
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
    api.getDay.mockRejectedValueOnce(new ApiError('unreachable', 'The server cannot be reached.'))
    await open()
    expect(wrapper.text()).toContain('Server unreachable.')

    void router.push({ name: 'broken' }).catch(() => {})
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('entry')
    expect(wrapper.find('[data-test="retired-notice"]').exists()).toBe(true)
    const loadRetry = wrapper.find('.error-text button')
    expect(loadRetry.element.hasAttribute('disabled')).toBe(true)

    await loadRetry.trigger('click')
    await flushPromises()
    expect(api.getDay).toHaveBeenCalledOnce()
    expect(api.getFood).not.toHaveBeenCalled()
  })

  it('does not load the food when the day answers after the screen was left', async () => {
    let answerDay: (day: DayView) => void = () => {}
    api.getDay.mockImplementation(() => new Promise<DayView>((resolve) => {
      answerDay = resolve
    }))
    await open()

    void router.push({ name: 'next' })
    await flushPromises()
    answerDay({ date: DATE, totals: { kcal: 60, protein: 5, fat: 3.2, carbs: 4 }, entries: [entry] })
    await flushPromises()
    expect(api.getFood).not.toHaveBeenCalled()

    nextLoads[0]()
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('next')
  })

  it('keeps the screen closed when two leaves go to the same screen and the older one fails, with an update running (same-URL leaves)', async () => {
    const answers: ((updated: EntryView) => void)[] = []
    api.updateEntry.mockImplementation(() => new Promise<EntryView>((resolve) => {
      answers.push(resolve)
    }))
    await open()
    await save('120')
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
    expect(router.currentRoute.value.name).toBe('entry')
    expect(wrapper.find('[data-test="amount-save"]').element.hasAttribute('disabled')).toBe(true)
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    answers[0]({ ...entry, grams: 120 })
    await flushPromises()
    expect(api.updateEntry).toHaveBeenCalledOnce()
    expect(router.currentRoute.value.name).toBe('entry')
    expect(toastMessages()).toEqual([])

    nextLoads[1]()
    await newer
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('next')
    expect(toastMessages()).toEqual([])
  })
})
