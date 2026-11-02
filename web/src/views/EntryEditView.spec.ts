// The entry editor asks before leaving while its update is running or uncertain, and an answer
// that arrives after the screen is gone changes nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { h, type Component } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { ApiError } from '@/api/client'
import type { DayView, EntryUpdate, EntryView, FoodView } from '@/api/types'
import { useToasts } from '@/composables/useToasts'
import EntryEditView from './EntryEditView.vue'

const api = vi.hoisted(() => ({
  getDay: vi.fn(),
  getFood: vi.fn(),
  updateEntry: vi.fn(),
  deleteEntry: vi.fn(),
}))

vi.mock('@/api/client', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/api/client')>()
  return { ...original, ...api }
})

const DATE = '2026-10-28'

const entry: EntryView = {
  id: 'e1', date: DATE, foodId: 12, foodName: 'Yogurt', manufacturerName: null,
  grams: 100, portionFraction: null, kcal: 60, protein: 5, fat: 3.2, carbs: 4,
}

const food: FoodView = {
  id: 12, name: 'Yogurt', manufacturerId: null, manufacturerName: null, isFavorite: false,
  basis: 'Per100g', kcal: 60, protein: 5, fat: 3.2, carbs: 4, standardPortionGrams: null, portions: [],
  source: 'Manual', isArchived: false,
}

const Stub: Component = { render: () => h('p', 'day screen') }

let router: Router
let wrapper: VueWrapper
/** Lets the next screen's on-demand part finish loading; used by the slow-destination test. */
let releaseNext: (() => void) | null = null
/** A second screen that loads on demand, for a leave that is accepted while another is pending. */
let releaseSecond: (() => void) | null = null

async function open(): Promise<void> {
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'today', component: Stub },
      { path: '/entry/:id', name: 'entry', component: EntryEditView },
      { path: '/food/:id', name: 'food', component: Stub },
      // The real app loads screens on demand, so a leave can take a moment to finish.
      { path: '/next', name: 'next', component: () => new Promise<Component>((resolve) => { releaseNext = () => resolve(Stub) }) },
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

  it('lets the editor save again when the leave is cancelled', async () => {
    const answers: ((updated: EntryView) => void)[] = []
    api.updateEntry.mockImplementation(() => new Promise<EntryView>((resolve) => {
      answers.push(resolve)
    }))
    await open()
    await save('120')
    vi.spyOn(window, 'confirm').mockReturnValue(true)

    // The next screen cannot be loaded, so the editor stays and must still be usable.
    void router.push({ name: 'broken' }).catch(() => {})
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('entry')

    answers[0]({ ...entry, grams: 120 })
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('entry')
    expect(toastMessages()).not.toContain('Entry saved')

    await save('130')
    expect(api.updateEntry).toHaveBeenCalledTimes(2)
    answers[1]({ ...entry, grams: 130 })
    await flushPromises()
    expect(toastMessages()).toContain('Entry saved')
  })
})
