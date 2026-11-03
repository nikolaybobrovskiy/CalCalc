// The AddView save of an entry (a new food with its entry, or a chosen food's amount), through
// the real component: one test per row of the save-flow state table (field lock, what Retry
// and Save send, status, Back) plus the rows for leaving while the save is still running.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, h, watch, type Component } from 'vue'
import { createMemoryHistory, createRouter, isNavigationFailure, RouterView, type Router } from 'vue-router'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { ApiError, type ApiResponse } from '@/api/client'
import type { EntryCreate, EntryUpdate, EntryView, FoodSearchItem } from '@/api/types'
import FoodResultList from '@/components/FoodResultList.vue'
import { SEARCH_DEBOUNCE_MS } from '@/composables/useFoodSearch'
import { useToasts } from '@/composables/useToasts'
import { RETIRED_NOTICE } from '@/lib/leaveWarning'
import AddView from './AddView.vue'

const api = vi.hoisted(() => ({
  searchFoods: vi.fn(),
  searchManufacturers: vi.fn(),
  createEntry: vi.fn(),
  updateEntry: vi.fn(),
  setFavorite: vi.fn(),
}))

vi.mock('@/data/repo', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/data/repo')>()
  return { ...original, ...api }
})

// Not today, so a finished save goes to the day screen for that date.
const DATE = '2026-10-28'

function saved(overrides: Partial<EntryView> = {}): EntryView {
  return {
    id: 'x', date: DATE, foodId: '12', foodName: 'Syrniki with raisins', manufacturerName: null,
    grams: 150, portionFraction: null, kcal: 330, protein: 22.5, fat: 15, carbs: 27, kcalPerPortion: null, proteinPerPortion: null, fatPerPortion: null, carbsPerPortion: null, kcalPer100g: null, proteinPer100g: null, fatPer100g: null, carbsPer100g: null,
    ...overrides,
  }
}

const FOOD: FoodSearchItem = {
  id: '12', name: 'Syrniki with raisins', manufacturerId: null, manufacturerName: null, isFavorite: false,
  basis: 'Per100g', kcal: 220, protein: 15, fat: 10, carbs: 18, standardPortionGrams: 200, portions: [],
}

const Stub: Component = { render: () => h('p', 'day screen') }

let router: Router
let wrapper: VueWrapper
let creates: EntryCreate[]
let updates: { id: string; body: EntryUpdate }[]
/** Lets the food screen's lazy part finish loading; used by the slow-destination test. */
let releaseFood: (() => void) | null = null
/** One entry per load of the slow food screen, oldest first, so each navigation can end on its own. */
let foodLoads: (() => void)[] = []

async function openAddView(options: { foodRoute?: 'slow' | 'broken' } = {}): Promise<void> {
  foodLoads = []
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'today', component: Stub },
      { path: '/day/:date', name: 'day', component: Stub },
      { path: '/add', name: 'add', component: AddView },
      // The real app loads the food editor on demand, so leaving the add screen can take a moment.
      {
        path: '/food/:id',
        name: 'food',
        component: options.foodRoute === 'slow'
          ? () => new Promise<Component>((resolve) => {
            releaseFood = () => resolve(Stub)
            foodLoads.push(releaseFood)
          })
          : options.foodRoute === 'broken'
            ? async () => { throw new Error('The food screen could not be loaded.') }
            : Stub,
      },
    ],
  })
  // A real entry behind the add screen, so browser Back is a history step.
  await router.push({ name: 'today' })
  await router.push({ name: 'add', query: { date: DATE } })
  await router.isReady()
  wrapper = mount(RouterView, { global: { plugins: [router] }, attachTo: document.body })
  await flushPromises()
}

async function openCreateForm(): Promise<void> {
  await openAddView()
  wrapper.findComponent(FoodResultList).vm.$emit('create', 'Syrniki with raisins')
  await flushPromises()
  await wrapper.find('[data-test="food-kcal"]').setValue('220')
  await wrapper.find('[data-test="food-protein"]').setValue('15')
  await wrapper.find('[data-test="food-fat"]').setValue('10')
  await wrapper.find('[data-test="food-carbs"]').setValue('18')
  await wrapper.find('[data-test="food-amount"]').setValue('150')
}

/** Picks a food from the result list, which opens the amount panel. */
async function openAmountPanel(food: FoodSearchItem = FOOD, options: { foodRoute?: 'slow' | 'broken' } = {}): Promise<void> {
  await openAddView(options)
  wrapper.findComponent(FoodResultList).vm.$emit('select', food)
  await flushPromises()
}

async function save(): Promise<void> {
  await wrapper.find('form').trigger('submit')
  await flushPromises()
}

async function retry(): Promise<void> {
  const button = wrapper.find('[data-test="save-status"] button')
  expect(button.exists()).toBe(true)
  await button.trigger('click')
  await flushPromises()
}

/** Browser or system Back: a real history step, not a router push. */
async function historyBack(): Promise<void> {
  router.back()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await flushPromises()
}

const locked = (): boolean => wrapper.find('fieldset').element.hasAttribute('disabled')
const status = (): string => wrapper.find('[data-test="save-status"]').text()
const hasRetry = (): boolean => wrapper.find('[data-test="save-status"] button').exists()
const routeName = (): unknown => router.currentRoute.value.name
const toastMessages = (): string[] => useToasts().toasts.map((toast) => toast.message)

/** The first create answers with `first`; later ones answer with `next`. */
function createAnswers(first: () => Promise<ApiResponse<EntryView>>, next: () => Promise<ApiResponse<EntryView>>): void {
  api.createEntry.mockImplementation(async (body: EntryCreate) => {
    creates.push(structuredClone(body))
    return creates.length === 1 ? first() : next()
  })
}

/** Every create stays pending until the test answers it, in the order they were sent. */
function createHangs(): ((response: ApiResponse<EntryView>) => void)[] {
  const answers: ((response: ApiResponse<EntryView>) => void)[] = []
  api.createEntry.mockImplementation((body: EntryCreate) => {
    creates.push(structuredClone(body))
    return new Promise<ApiResponse<EntryView>>((resolve) => {
      answers.push(resolve)
    })
  })
  return answers
}

const unreachable = () => Promise.reject(new ApiError('unreachable', 'The server cannot be reached.'))
const created = (grams = 150) => Promise.resolve({ status: 201, data: saved({ grams }) })

describe('AddView save flow', () => {
  beforeEach(() => {
    creates = []
    updates = []
    api.searchFoods.mockResolvedValue([])
    api.searchManufacturers.mockResolvedValue([])
    api.updateEntry.mockImplementation(async (id: string, body: EntryUpdate) => {
      updates.push({ id, body })
      return saved({ grams: body.grams ?? 150 })
    })
    const { dismiss, toasts } = useToasts()
    toasts.slice().forEach((toast) => dismiss(toast.id))
  })

  afterEach(() => {
    wrapper?.unmount()
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  it('starts unlocked with no status (idle)', async () => {
    await openCreateForm()
    expect(locked()).toBe(false)
    expect(wrapper.find('[data-test="save-status"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="food-locked"]').exists()).toBe(false)
  })

  it('locks the food and disables Save while sending, then leaves on 201 (sending, saved)', async () => {
    const answers = createHangs()
    await openCreateForm()
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(locked()).toBe(true)
    expect(wrapper.find('[data-test="food-save"]').element.hasAttribute('disabled')).toBe(true)
    expect(status()).toContain('Saving')
    expect(hasRetry()).toBe(false)
    expect(creates[0]).toMatchObject({ date: DATE, foodId: null, grams: 150, newFood: { name: 'Syrniki with raisins', kcal: 220 } })

    answers[0]({ status: 201, data: saved() })
    await flushPromises()
    expect(routeName()).toBe('day')
  })

  it('unlocks the food after a 400 on the create request', async () => {
    createAnswers(
      () => Promise.reject(new ApiError('validation', 'One or more validation errors occurred.', 400, { 'newFood.kcal': ['Must be at most 900.'] })),
      created,
    )
    await openCreateForm()
    await save()

    expect(locked()).toBe(false)
    expect(status()).toBe('Not saved: check the highlighted fields.')
    expect(hasRetry()).toBe(false)
    expect(wrapper.text()).toContain('Must be at most 900.')

    // The corrected food goes out with the same entry id.
    await wrapper.find('[data-test="food-kcal"]').setValue('230')
    await save()
    expect(creates[1].newFood?.kcal).toBe(230)
    expect(creates[1].id).toBe(creates[0].id)
    expect(routeName()).toBe('day')
  })

  it('keeps the food locked after a 400 on the follow-up PUT', async () => {
    // An earlier attempt saved 150 g; the form now says 6000 g, which the PUT rejects.
    api.createEntry.mockImplementation(async (body: EntryCreate) => {
      creates.push(structuredClone(body))
      return { status: 200, data: saved({ grams: 150 }) }
    })
    api.updateEntry.mockImplementationOnce(async (id: string, body: EntryUpdate) => {
      updates.push({ id, body })
      throw new ApiError('validation', 'One or more validation errors occurred.', 400, { grams: ['Must be more than 0 and at most 5000 g.'] })
    })
    await openCreateForm()
    await wrapper.find('[data-test="food-amount"]').setValue('6000')
    await save()

    expect(locked()).toBe(true)
    expect(status()).toBe('Not saved: check the highlighted fields.')
    expect(hasRetry()).toBe(false)
    expect(wrapper.text()).toContain('Must be more than 0 and at most 5000 g.')

    // Save again with a corrected amount: the food sent is the first one, the PUT fixes the amount.
    await wrapper.find('[data-test="food-amount"]').setValue('200')
    await save()
    expect(creates[1].newFood).toEqual(creates[0].newFood)
    expect(updates[1].body).toEqual({ date: DATE, grams: 200, portionFraction: null })
    expect(routeName()).toBe('day')
  })

  it('locks the food when no answer came and Retry sends the same food with the same id (uncertain)', async () => {
    createAnswers(unreachable, created)
    await openCreateForm()
    await save()

    expect(locked()).toBe(true)
    expect(status()).toContain('Server unreachable. Not sure it saved.')
    expect(wrapper.find('[data-test="food-locked"]').text()).toContain('Not sure the last save went through')

    await retry()
    expect(creates).toHaveLength(2)
    expect(creates[1]).toEqual(creates[0])
    expect(routeName()).toBe('day')
  })

  it('stays uncertain when the follow-up PUT gets no answer, and Retry repeats POST and PUT', async () => {
    api.createEntry.mockImplementation(async (body: EntryCreate) => {
      creates.push(structuredClone(body))
      return { status: 200, data: saved({ grams: 150 }) }
    })
    api.updateEntry.mockImplementationOnce(async (id: string, body: EntryUpdate) => {
      updates.push({ id, body })
      throw new ApiError('aborted', 'The request was cancelled.')
    })
    await openCreateForm()
    await wrapper.find('[data-test="food-amount"]').setValue('200')
    await save()

    expect(locked()).toBe(true)
    expect(status()).toContain('No answer in time. Not sure it saved.')

    await retry()
    expect(creates).toHaveLength(2)
    expect(updates).toHaveLength(2)
    expect(updates[1].body.grams).toBe(200)
    expect(routeName()).toBe('day')
  })

  it('offers Retry after a server error and sends the same food (failed, not validation)', async () => {
    createAnswers(() => Promise.reject(new ApiError('server', 'The server answered 500.', 500)), created)
    await openCreateForm()
    await save()

    expect(locked()).toBe(true)
    expect(status()).toContain('Not saved: The server answered 500.')
    expect(hasRetry()).toBe(true)
    await retry()
    expect(creates[1]).toEqual(creates[0])
    expect(routeName()).toBe('day')
  })

  it('sends the changed amount but the first food on Retry', async () => {
    createAnswers(unreachable, () => Promise.resolve({ status: 200, data: saved({ grams: 150 }) }))
    await openCreateForm()
    await save()

    await wrapper.find('[data-test="food-amount"]').setValue('180')
    await retry()
    expect(creates[1].id).toBe(creates[0].id)
    expect(creates[1].newFood).toEqual(creates[0].newFood)
    expect(creates[1].grams).toBe(180)
    // The first attempt had saved 150 g, so the PUT brings the entry to 180 g.
    expect(updates).toEqual([{ id: creates[0].id, body: { date: DATE, grams: 180, portionFraction: null } }])
  })

  it('ignores edits to locked food fields', async () => {
    createAnswers(unreachable, created)
    await openCreateForm()
    await save()

    await wrapper.find('[data-test="food-kcal"]').setValue('999')
    await wrapper.find('[data-test="food-name"]').setValue('Something else')
    await retry()
    expect(creates[1].newFood).toEqual(creates[0].newFood)
    expect(creates[1].newFood?.kcal).toBe(220)
  })

  it('reports a mismatch without Retry when an earlier attempt saved a different food', async () => {
    createAnswers(() => Promise.resolve({ status: 200, data: saved({ foodName: 'Syrniki' }) }), created)
    await openCreateForm()
    await save()

    expect(locked()).toBe(true)
    expect(status()).toContain('An earlier attempt already saved this entry')
    expect(hasRetry()).toBe(false)
    expect(updates).toHaveLength(0)
  })

  it('sends nothing for an empty, zero, negative or invalid amount, on Save and on Retry', async () => {
    createAnswers(unreachable, created)
    await openCreateForm()
    for (const amount of ['', '0', '-20', 'abc']) {
      await wrapper.find('[data-test="food-amount"]').setValue(amount)
      await save()
      expect(creates).toHaveLength(0)
      expect(wrapper.text()).toContain('Enter a number of grams.')
    }

    await wrapper.find('[data-test="food-amount"]').setValue('150')
    await save()
    expect(creates).toHaveLength(1)

    await wrapper.find('[data-test="food-amount"]').setValue('abc')
    await retry()
    expect(creates).toHaveLength(1)
    expect(wrapper.text()).toContain('Enter a number of grams.')
  })

  it('asks before the in-app Back leaves an uncertain save', async () => {
    createAnswers(unreachable, created)
    await openCreateForm()
    await save()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)

    await wrapper.find('button[aria-label="Back to search"]').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledOnce()
    expect(wrapper.find('form').exists()).toBe(true)
    expect(locked()).toBe(true)

    // Staying keeps the same entry id for the retry.
    await retry()
    expect(creates[1].id).toBe(creates[0].id)
  })

  it('leaves to search after the in-app Back is confirmed', async () => {
    createAnswers(unreachable, created)
    await openCreateForm()
    await save()
    vi.spyOn(window, 'confirm').mockReturnValue(true)

    await wrapper.find('button[aria-label="Back to search"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('form').exists()).toBe(false)
    expect(wrapper.find('[data-test="search-input"]').exists()).toBe(true)
  })

  it('gives the form up once the in-app Back is confirmed, so nothing asks or saves again', async () => {
    const answers = createHangs()
    await openAmountPanel()
    await wrapper.find('[data-test="amount-grams"]').setValue('150')
    await save()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)

    await wrapper.find('button[aria-label="Back to search"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-test="search-input"]').exists()).toBe(true)

    // The abandoned request answers on the search screen: no toast and no navigation.
    answers[0]({ status: 201, data: saved() })
    await flushPromises()
    expect(routeName()).toBe('add')
    expect(toastMessages()).not.toContain('Saved')

    // Leaving the screen asks nothing now: the form and its entry id were given up.
    await wrapper.find(`a[href="/day/${DATE}"]`).trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledOnce()
    expect(routeName()).toBe('day')
  })

  it('asks before browser Back leaves an uncertain save', async () => {
    createAnswers(unreachable, created)
    await openCreateForm()
    await save()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)

    await historyBack()
    expect(confirm).toHaveBeenCalledOnce()
    expect(routeName()).toBe('add')

    confirm.mockReturnValue(true)
    await historyBack()
    expect(routeName()).toBe('today')
  })

  it('asks before the in-app Back leaves a save that is still running, and one entry is logged', async () => {
    // The round-4 reproduction: Save, then Back while the request runs. Before the fix the form
    // was dropped without a question, so the same food could be logged again under a new id.
    const answers = createHangs()
    await openAmountPanel()
    await wrapper.find('[data-test="amount-grams"]').setValue('150')
    await save()
    expect(status()).toContain('Saving')
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)

    await wrapper.find('button[aria-label="Back to search"]').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledOnce()
    expect(wrapper.find('[data-test="amount-grams"]').exists()).toBe(true)

    // Staying keeps the form and its entry id, so this answer is the only entry logged.
    answers[0]({ status: 201, data: saved() })
    await flushPromises()
    expect(creates).toHaveLength(1)
    expect(routeName()).toBe('day')
    expect(toastMessages()).toContain('Saved')
  })

  it('asks before browser Back leaves a save that is still running', async () => {
    createHangs()
    await openAmountPanel()
    await wrapper.find('[data-test="amount-grams"]').setValue('150')
    await save()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)

    await historyBack()
    expect(confirm).toHaveBeenCalledOnce()
    expect(routeName()).toBe('add')

    confirm.mockReturnValue(true)
    await historyBack()
    expect(routeName()).toBe('today')
  })

  it('asks before the Edit food link leaves a save that is still running', async () => {
    createHangs()
    await openAmountPanel()
    await wrapper.find('[data-test="amount-grams"]').setValue('150')
    await save()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)

    await wrapper.find('a[href="/food/12"]').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledOnce()
    expect(routeName()).toBe('add')

    confirm.mockReturnValue(true)
    await wrapper.find('a[href="/food/12"]').trigger('click')
    await flushPromises()
    expect(routeName()).toBe('food')
  })

  it('locks the amount while a new food and its entry are saved', async () => {
    const answers = createHangs()
    await openCreateForm()
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(wrapper.find('[data-test="food-amount"]').element.hasAttribute('disabled')).toBe(true)
    answers[0]({ status: 201, data: saved() })
    await flushPromises()
    expect(routeName()).toBe('day')
  })

  it('locks the grams and the portion buttons while a chosen food is saved', async () => {
    const answers = createHangs()
    await openAmountPanel()
    await wrapper.find('[data-test="amount-grams"]').setValue('150')
    await save()

    expect(wrapper.find('[data-test="amount-grams"]').element.hasAttribute('disabled')).toBe(true)
    expect(wrapper.find('[data-test="fraction-0.5"]').element.hasAttribute('disabled')).toBe(true)
    expect(wrapper.find('[data-test="fraction-1"]').element.hasAttribute('disabled')).toBe(true)

    answers[0]({ status: 201, data: saved() })
    await flushPromises()
    expect(creates[0].grams).toBe(150)
    expect(routeName()).toBe('day')
  })

  it('locks the named portion buttons while a chosen food is saved', async () => {
    const answers = createHangs()
    const glass: FoodSearchItem = { ...FOOD, portions: [{ id: '3', name: 'Glass', grams: 250 }] }
    await openAmountPanel(glass)
    await wrapper.find('[data-test="amount-grams"]').setValue('150')
    await save()

    expect(wrapper.find('[data-test="fraction-1.5"]').element.hasAttribute('disabled')).toBe(true)
    expect(wrapper.find('[data-test="portion-Glass"]').element.hasAttribute('disabled')).toBe(true)

    answers[0]({ status: 201, data: saved() })
    await flushPromises()
    expect(routeName()).toBe('day')
  })

  it('does not let a finished save act on the form that replaced it', async () => {
    const answers = createHangs()
    await openAmountPanel()
    await wrapper.find('[data-test="amount-grams"]').setValue('150')
    await save()

    // Leave while the request runs, then open another form and save it.
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await wrapper.find('button[aria-label="Back to search"]').trigger('click')
    await flushPromises()
    wrapper.findComponent(FoodResultList).vm.$emit('create', 'Yogurt')
    await flushPromises()
    await wrapper.find('[data-test="food-kcal"]').setValue('60')
    await wrapper.find('[data-test="food-protein"]').setValue('5')
    await wrapper.find('[data-test="food-fat"]').setValue('3.2')
    await wrapper.find('[data-test="food-carbs"]').setValue('4')
    await wrapper.find('[data-test="food-amount"]').setValue('100')
    await save()

    expect(creates).toHaveLength(2)
    expect(creates[1].id).not.toBe(creates[0].id)

    // The abandoned save answers first: no toast, no navigation, the new form is untouched.
    answers[0]({ status: 201, data: saved() })
    await flushPromises()
    expect(routeName()).toBe('add')
    expect(toastMessages()).not.toContain('Saved')
    expect(status()).toContain('Saving')

    answers[1]({ status: 201, data: saved({ grams: 100, foodName: 'Yogurt' }) })
    await flushPromises()
    expect(routeName()).toBe('day')
    expect(toastMessages()).toContain('Saved')
  })

  it('does not toast or navigate when a save ends after the screen was left', async () => {
    const answers = createHangs()
    await openAmountPanel()
    await wrapper.find('[data-test="amount-grams"]').setValue('150')
    await save()

    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await historyBack()
    expect(routeName()).toBe('today')

    answers[0]({ status: 201, data: saved() })
    await flushPromises()
    expect(routeName()).toBe('today')
    expect(toastMessages()).not.toContain('Saved')
  })

  it('does not toast or navigate when a save ends while the next screen is still loading', async () => {
    // The food editor is loaded on demand, so after a confirmed leave the add screen is still up
    // for a moment. A save that answers in that gap must not toast or navigate.
    const answers = createHangs()
    await openAmountPanel(FOOD, { foodRoute: 'slow' })
    await wrapper.find('[data-test="amount-grams"]').setValue('150')
    await save()
    vi.spyOn(window, 'confirm').mockReturnValue(true)

    await wrapper.find('a[href="/food/12"]').trigger('click')
    await flushPromises()
    expect(routeName()).toBe('add')

    answers[0]({ status: 201, data: saved() })
    await flushPromises()
    expect(routeName()).toBe('add')
    expect(toastMessages()).not.toContain('Saved')

    releaseFood?.()
    await flushPromises()
    expect(routeName()).toBe('food')
  })

  it('does nothing when Save is pressed while the accepted leave is still loading', async () => {
    // The round-3 reproduction: after a confirmed leave the screen stays up until the next screen
    // is loaded. Save and the amount must not work there, or the save would cancel the leave.
    const answers = createHangs()
    await openAmountPanel(FOOD, { foodRoute: 'slow' })
    await wrapper.find('[data-test="amount-grams"]').setValue('150')
    await save()
    vi.spyOn(window, 'confirm').mockReturnValue(true)

    await wrapper.find('a[href="/food/12"]').trigger('click')
    await flushPromises()
    expect(routeName()).toBe('add')

    expect(wrapper.find('[data-test="amount-save"]').element.hasAttribute('disabled')).toBe(true)
    expect(wrapper.find('[data-test="amount-grams"]').element.hasAttribute('disabled')).toBe(true)
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(creates).toHaveLength(1)

    // The abandoned request answers: still no toast and no navigation of its own.
    answers[0]({ status: 201, data: saved() })
    await flushPromises()
    expect(routeName()).toBe('add')
    expect(toastMessages()).not.toContain('Saved')

    releaseFood?.()
    await flushPromises()
    expect(routeName()).toBe('food')
  })

  it('shows the retired notice and keeps Save disabled when the leave fails', async () => {
    // The food screen fails to load, so the add screen stays. The leave was accepted, so the form
    // is closed for good: no save from it, and the notice offers a reload.
    const answers = createHangs()
    await openAmountPanel(FOOD, { foodRoute: 'broken' })
    await wrapper.find('[data-test="amount-grams"]').setValue('150')
    await save()
    vi.spyOn(window, 'confirm').mockReturnValue(true)

    await wrapper.find('a[href="/food/12"]').trigger('click')
    await flushPromises()
    expect(routeName()).toBe('add')
    expect(wrapper.find('[data-test="retired-notice"]').text()).toContain(RETIRED_NOTICE)
    expect(wrapper.find('[data-test="retired-reload"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="amount-save"]').element.hasAttribute('disabled')).toBe(true)
    expect(wrapper.find('[data-test="amount-grams"]').element.hasAttribute('disabled')).toBe(true)

    // The abandoned attempt's answer changes nothing, and Save sends nothing.
    answers[0]({ status: 201, data: saved() })
    await flushPromises()
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(creates).toHaveLength(1)
    expect(routeName()).toBe('add')
    expect(toastMessages()).not.toContain('Saved')
    expect(wrapper.find('[data-test="save-status"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="amount-save"]').element.hasAttribute('disabled')).toBe(true)
  })

  it('keeps the screen closed when two leaves go to the same screen and the older one fails (same-URL leaves)', async () => {
    // The round-4 reproduction: two accepted leaves to the same URL while the save runs. The older
    // navigation ends as a failure while the newer one is still loading; before the fix that failure
    // gave the form back, so a second POST, a "Saved" toast and a navigation to the day followed.
    const answers = createHangs()
    await openAmountPanel(FOOD, { foodRoute: 'slow' })
    await wrapper.find('[data-test="amount-grams"]').setValue('150')
    await save()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)

    const older = router.push({ name: 'food', params: { id: '12' } })
    await flushPromises()
    const newer = router.push({ name: 'food', params: { id: '12' } })
    await flushPromises()
    // The second leave asks nothing: the form was already closed by the first one.
    expect(confirm).toHaveBeenCalledOnce()
    expect(foodLoads).toHaveLength(2)

    foodLoads[0]()
    expect(isNavigationFailure(await older)).toBe(true)
    await flushPromises()
    expect(routeName()).toBe('add')
    expect(wrapper.find('[data-test="amount-save"]').element.hasAttribute('disabled')).toBe(true)
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    answers[0]({ status: 201, data: saved() })
    await flushPromises()
    expect(creates).toHaveLength(1)
    expect(toastMessages()).not.toContain('Saved')
    expect(routeName()).toBe('add')

    foodLoads[1]()
    await newer
    await flushPromises()
    expect(routeName()).toBe('food')
    expect(creates).toHaveLength(1)
    expect(toastMessages()).not.toContain('Saved')
  })

  it.each(['finished', 'failed'] as const)('says and searches nothing when a favourite request ends after a %s leave', async (outcome) => {
    let answerFavorite: (error: ApiError) => void = () => {}
    api.setFavorite.mockImplementation(() => new Promise<void>((_resolve, reject) => {
      answerFavorite = reject
    }))
    await openAddView(outcome === 'failed' ? { foodRoute: 'broken' } : {})
    const searches = api.searchFoods.mock.calls.length
    wrapper.findComponent(FoodResultList).vm.$emit('toggle-favorite', FOOD)
    await flushPromises()
    expect(api.setFavorite).toHaveBeenCalledOnce()

    await router.push({ name: 'food', params: { id: '12' } }).catch(() => {})
    await flushPromises()
    expect(routeName()).toBe(outcome === 'failed' ? 'add' : 'food')

    answerFavorite(new ApiError('unreachable', 'The server cannot be reached.'))
    await flushPromises()
    expect(toastMessages()).toEqual([])
    expect(api.searchFoods.mock.calls.length).toBe(searches)
  })

  it('sends no search from a retired search screen', async () => {
    api.searchFoods.mockRejectedValue(new ApiError('unreachable', 'The server cannot be reached.'))
    await openAddView({ foodRoute: 'broken' })
    expect(wrapper.text()).toContain('Server unreachable.')
    // Typing schedules a search for a moment later; the leave comes before it is sent.
    await wrapper.find('[data-test="search-input"]').setValue('kef')
    const searches = api.searchFoods.mock.calls.length

    await router.push({ name: 'food', params: { id: '12' } }).catch(() => {})
    await flushPromises()
    expect(routeName()).toBe('add')
    expect(wrapper.find('[data-test="retired-notice"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="search-input"]').element.hasAttribute('disabled')).toBe(true)
    const searchRetry = wrapper.find('.error-text button')
    expect(searchRetry.element.hasAttribute('disabled')).toBe(true)

    await searchRetry.trigger('click')
    await new Promise((resolve) => setTimeout(resolve, SEARCH_DEBOUNCE_MS + 50))
    await flushPromises()
    expect(api.searchFoods.mock.calls.length).toBe(searches)
  })

  it.each(['amount', 'new food'] as const)('lets the leave win when it is accepted just as a save finishes (%s)', async (form) => {
    // A save that finishes reaches this screen a few promise steps after useSave lets its answer
    // through. A leave accepted in that moment (it asks nothing, the save is done) retires the
    // screen; from then on the save must not toast or navigate. The leave is tried at each step.
    for (let steps = 0; steps <= 8; steps++) {
      if (steps > 0) {
        wrapper.unmount()
      }
      creates = []
      const answers = createHangs()
      if (form === 'amount') {
        await openAmountPanel(FOOD, { foodRoute: 'slow' })
        await wrapper.find('[data-test="amount-grams"]').setValue('150')
      } else {
        await openAddView({ foodRoute: 'slow' })
        wrapper.findComponent(FoodResultList).vm.$emit('create', 'Syrniki with raisins')
        await flushPromises()
        for (const [field, value] of [['kcal', '220'], ['protein', '15'], ['fat', '10'], ['carbs', '18'], ['amount', '150']]) {
          await wrapper.find(`[data-test="food-${field}"]`).setValue(value)
        }
      }
      await save()
      expect(creates).toHaveLength(1)

      // Records, in order, when the screen retires and every toast or navigation it starts.
      const log: string[] = []
      const view = wrapper.findComponent(AddView).vm as unknown as { retired: boolean }
      const scope = effectScope()
      scope.run(() => {
        watch(() => view.retired, (now) => { if (now) log.push('retired') }, { flush: 'sync' })
        watch(() => toastMessages().length, (now, before) => { if (now > before) log.push('toast') }, { flush: 'sync' })
      })
      const realPush = router.push.bind(router)
      vi.spyOn(router, 'push').mockImplementation((to) => {
        log.push('navigate')
        return realPush(to)
      })

      answers[0]({ status: 201, data: saved() })
      for (let i = 0; i < steps; i++) {
        await Promise.resolve()
      }
      const leave = realPush({ name: 'food', params: { id: '12' } })
      await flushPromises()
      foodLoads.forEach((load) => load())
      await leave
      await flushPromises()
      scope.stop()

      expect(log, `leave after ${steps} promise steps`).toContain('retired')
      expect(log.slice(log.indexOf('retired') + 1), `leave after ${steps} promise steps: ${log.join(', ')}`).toEqual([])
    }
  })

  it('shows "Enter a number of grams." when Retry is pressed with an empty amount', async () => {
    createAnswers(unreachable, created)
    await openAmountPanel()
    await wrapper.find('[data-test="amount-grams"]').setValue('150')
    await save()
    expect(status()).toContain('Not sure it saved')

    await wrapper.find('[data-test="amount-grams"]').setValue('')
    await retry()
    expect(creates).toHaveLength(1)
    expect(wrapper.text()).toContain('Enter a number of grams.')
  })
})
