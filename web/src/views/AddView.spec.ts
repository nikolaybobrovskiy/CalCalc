// The AddView save of a new food with its entry, through the real component: one test per
// row of the save-flow state table (field lock, what Retry and Save send, status, Back).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { h } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { ApiError, type ApiResponse } from '@/api/client'
import type { EntryCreate, EntryUpdate, EntryView } from '@/api/types'
import FoodResultList from '@/components/FoodResultList.vue'
import AddView from './AddView.vue'

const api = vi.hoisted(() => ({
  searchFoods: vi.fn(),
  searchManufacturers: vi.fn(),
  createEntry: vi.fn(),
  updateEntry: vi.fn(),
}))

vi.mock('@/api/client', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/api/client')>()
  return { ...original, ...api }
})

// Not today, so a finished save goes to the day screen for that date.
const DATE = '2026-10-28'

function saved(overrides: Partial<EntryView> = {}): EntryView {
  return {
    id: 'x', date: DATE, foodId: 12, foodName: 'Syrniki with raisins', manufacturerName: null,
    grams: 150, portionFraction: null, kcal: 330, protein: 22.5, fat: 15, carbs: 27,
    ...overrides,
  }
}

const Stub = { render: () => h('p', 'day screen') }

let router: Router
let wrapper: VueWrapper
let creates: EntryCreate[]
let updates: { id: string; body: EntryUpdate }[]

async function openCreateForm(): Promise<void> {
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'today', component: Stub },
      { path: '/day/:date', name: 'day', component: Stub },
      { path: '/add', name: 'add', component: AddView },
      { path: '/food/:id', name: 'food', component: Stub },
    ],
  })
  await router.push({ name: 'add', query: { date: DATE } })
  await router.isReady()
  wrapper = mount(RouterView, { global: { plugins: [router] }, attachTo: document.body })
  await flushPromises()
  wrapper.findComponent(FoodResultList).vm.$emit('create', 'Syrniki with raisins')
  await flushPromises()
  await wrapper.find('[data-test="food-kcal"]').setValue('220')
  await wrapper.find('[data-test="food-protein"]').setValue('15')
  await wrapper.find('[data-test="food-fat"]').setValue('10')
  await wrapper.find('[data-test="food-carbs"]').setValue('18')
  await wrapper.find('[data-test="food-amount"]').setValue('150')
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

const locked = (): boolean => wrapper.find('fieldset').element.hasAttribute('disabled')
const status = (): string => wrapper.find('[data-test="save-status"]').text()
const hasRetry = (): boolean => wrapper.find('[data-test="save-status"] button').exists()
const routeName = (): unknown => router.currentRoute.value.name

/** The first create answers with `first`; later ones answer with `next`. */
function createAnswers(first: () => Promise<ApiResponse<EntryView>>, next: () => Promise<ApiResponse<EntryView>>): void {
  api.createEntry.mockImplementation(async (body: EntryCreate) => {
    creates.push(structuredClone(body))
    return creates.length === 1 ? first() : next()
  })
}

const unreachable = () => Promise.reject(new ApiError('unreachable', 'The server cannot be reached.'))
const created = (grams = 150) => Promise.resolve({ status: 201, data: saved({ grams }) })

describe('AddView new food and entry save', () => {
  beforeEach(() => {
    creates = []
    updates = []
    api.searchFoods.mockResolvedValue([])
    api.searchManufacturers.mockResolvedValue([])
    api.updateEntry.mockImplementation(async (id: string, body: EntryUpdate) => {
      updates.push({ id, body })
      return saved({ grams: body.grams ?? 150 })
    })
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
    let answer: (r: ApiResponse<EntryView>) => void = () => {}
    api.createEntry.mockImplementation((body: EntryCreate) => {
      creates.push(structuredClone(body))
      return new Promise((resolve) => { answer = resolve })
    })
    await openCreateForm()
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(locked()).toBe(true)
    expect(wrapper.find('[data-test="food-save"]').element.hasAttribute('disabled')).toBe(true)
    expect(status()).toContain('Saving')
    expect(hasRetry()).toBe(false)
    expect(creates[0]).toMatchObject({ date: DATE, foodId: null, grams: 150, newFood: { name: 'Syrniki with raisins', kcal: 220 } })

    answer({ status: 201, data: saved() })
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

  it('sends nothing for an empty or invalid amount, on Save and on Retry', async () => {
    createAnswers(unreachable, created)
    await openCreateForm()
    await wrapper.find('[data-test="food-amount"]').setValue('')
    await save()
    expect(creates).toHaveLength(0)
    expect(wrapper.text()).toContain('Enter a number of grams.')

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

  it('asks before browser Back leaves an uncertain save', async () => {
    createAnswers(unreachable, created)
    await openCreateForm()
    await save()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)

    await router.push({ name: 'today' })
    await flushPromises()
    expect(confirm).toHaveBeenCalledOnce()
    expect(routeName()).toBe('add')

    confirm.mockReturnValue(true)
    await router.push({ name: 'today' })
    await flushPromises()
    expect(routeName()).toBe('today')
  })
})
