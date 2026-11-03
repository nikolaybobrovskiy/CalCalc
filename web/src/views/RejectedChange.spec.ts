// The fix-or-discard flow in the editors (design: Offline sync, UI states): an item whose change
// the server did not accept opens with a notice that says why, the server's errors under the
// fields they name, and a Discard button that drops the change and goes back.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { h, type Component } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { DayView, EntryView, FoodView } from '@/api/types'
import { useToasts } from '@/composables/useToasts'
import { appSync } from '@/data/appSync'
import type { RejectedChange } from '@/data/sync'
import ScreenView from '@/components/ScreenView.vue'
import { routes } from '@/router'
import EntryEditView from './EntryEditView.vue'
import FoodEditView from './FoodEditView.vue'
import QuickEntryView from './QuickEntryView.vue'

const api = vi.hoisted(() => ({
  getDay: vi.fn(),
  getFood: vi.fn(),
  updateFood: vi.fn(),
  updateEntry: vi.fn(),
  searchManufacturers: vi.fn(),
}))

vi.mock('@/data/repo', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/data/repo')>()
  return { ...original, ...api }
})

const FOOD = 'aaaaaaaa-0000-4000-8000-000000000001'
const DATE = '2026-11-02'

const kefir: FoodView = {
  id: FOOD, name: 'Kefir 2.5%', manufacturerId: 'm-1', manufacturerName: 'Prostokvashino', isFavorite: false,
  basis: 'Per100g', kcal: 53, protein: 2.9, fat: 2.5, carbs: 4, standardPortionGrams: null, portions: [],
  source: 'Manual', isArchived: false,
}

const kefirEntry: EntryView = {
  id: 'e-1', date: DATE, kind: 'Food', foodId: FOOD, foodName: 'Kefir 2.5%', note: null, manufacturerName: 'Prostokvashino',
  grams: 250, portionFraction: null, kcal: 132.5, protein: 7.3, fat: 6.3, carbs: 10,
  kcalPerPortion: null, proteinPerPortion: null, fatPerPortion: null, carbsPerPortion: null,
  kcalPer100g: 53, proteinPer100g: 2.9, fatPer100g: 2.5, carbsPer100g: 4,
}

const quickEntry: EntryView = {
  ...kefirEntry, id: 'e-2', kind: 'Quick', foodId: null, foodName: 'Dinner out', note: 'Dinner out', manufacturerName: null,
  grams: null, kcal: 420, protein: 20, fat: 15, carbs: 50, kcalPer100g: null, proteinPer100g: null, fatPer100g: null, carbsPer100g: null,
}

function rejection(change: Partial<RejectedChange>): RejectedChange {
  return { opId: 'op-1', itemKey: `food:${FOOD}`, name: 'Kefir 2.5%', type: 'UpsertFood', date: null, kind: null, errors: {}, ...change }
}

let router: Router
let wrapper: VueWrapper

async function open(route: { name: string; params: { id: string }; query?: Record<string, string> }, component: Component): Promise<void> {
  const Stub: Component = { render: () => h('p', 'day screen') }
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'today', component: Stub },
      { path: '/food/:id', name: 'food', component: route.name === 'food' ? component : Stub },
      { path: '/entry/:id', name: 'entry', component: route.name === 'entry' ? component : Stub },
      { path: '/quick/:id?', name: 'quick', component: route.name === 'quick' ? component : Stub },
    ],
  })
  await router.push({ name: 'today' })
  await router.push(route)
  await router.isReady()
  wrapper = mount(RouterView, { global: { plugins: [router] }, attachTo: document.body })
  await flushPromises()
}

const toastMessages = (): string[] => useToasts().toasts.map((toast) => toast.message)

describe('fixing or discarding a change the server did not accept', () => {
  beforeEach(() => {
    const { dismiss, toasts } = useToasts()
    toasts.slice().forEach((toast) => dismiss(toast.id))
    api.getFood.mockResolvedValue(kefir)
    api.updateFood.mockImplementation(async () => kefir)
    api.searchManufacturers.mockResolvedValue([])
    const day: DayView = { date: DATE, totals: { kcal: 552.5, protein: 27.3, fat: 21.3, carbs: 60 }, entries: [kefirEntry, quickEntry] }
    api.getDay.mockResolvedValue(day)
    api.updateEntry.mockImplementation(async () => kefirEntry)
  })

  afterEach(() => {
    wrapper?.unmount()
    appSync.state.rejected = []
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  it('shows why a food change was not accepted, with the error under its field', async () => {
    appSync.state.rejected = [rejection({ errors: { 'food.manufacturerUid': ['The manufacturer is archived.'] } })]

    await open({ name: 'food', params: { id: FOOD } }, FoodEditView)

    expect(wrapper.find('[data-test="rejected-notice"]').text()).toContain('Your change to Kefir 2.5% was not accepted: The manufacturer is archived.')
    expect(wrapper.findAll('.field-error').map((e) => e.text())).toContain('The manufacturer is archived.')
  })

  it('shows no notice for a food without a rejected change', async () => {
    appSync.state.rejected = [rejection({ itemKey: 'food:other' })]

    await open({ name: 'food', params: { id: FOOD } }, FoodEditView)

    expect(wrapper.find('[data-test="rejected-notice"]').exists()).toBe(false)
  })

  it('discards the food change and goes back without asking', async () => {
    appSync.state.rejected = [rejection({ errors: { 'food.kcal': ['Check the kcal.'] } })]
    const discard = vi.spyOn(appSync, 'discardRejected').mockImplementation(async () => {
      appSync.state.rejected = []
    })
    const confirm = vi.spyOn(window, 'confirm')
    await open({ name: 'food', params: { id: FOOD } }, FoodEditView)

    await wrapper.find('[data-test="rejected-notice-discard"]').trigger('click')
    await flushPromises()

    expect(discard).toHaveBeenCalledWith('op-1')
    expect(confirm).not.toHaveBeenCalled()
    expect(router.currentRoute.value.name).toBe('today')
    expect(toastMessages()).toContain('Change discarded')
  })

  it('fixes the food by saving it again', async () => {
    appSync.state.rejected = [rejection({ errors: { 'food.kcal': ['Check the kcal.'] } })]
    await open({ name: 'food', params: { id: FOOD } }, FoodEditView)

    await wrapper.find('[data-test="food-kcal"]').setValue('55')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(api.updateFood).toHaveBeenCalledOnce()
    expect(router.currentRoute.value.name).toBe('today')
  })

  it('shows a rejected entry change in the entry editor and discards it', async () => {
    appSync.state.rejected = [rejection({ opId: 'op-2', itemKey: 'entry:e-1', type: 'UpsertEntry', date: DATE, kind: 'Food', errors: { 'entry.foodUid': ['The food is archived.'] } })]
    const discard = vi.spyOn(appSync, 'discardRejected').mockImplementation(async () => {
      appSync.state.rejected = []
    })
    await open({ name: 'entry', params: { id: 'e-1' }, query: { date: DATE } }, EntryEditView)

    expect(wrapper.find('[data-test="rejected-notice"]').text()).toContain('Your change to Kefir 2.5% was not accepted: The food is archived.')

    await wrapper.find('[data-test="rejected-notice-discard"]').trigger('click')
    await flushPromises()

    expect(discard).toHaveBeenCalledWith('op-2')
    expect(router.currentRoute.value.name).toBe('today')
  })

  it('puts a rejected quick entry error under its field', async () => {
    appSync.state.rejected = [rejection({ opId: 'op-3', itemKey: 'entry:e-2', name: 'Dinner out', type: 'UpsertEntry', date: DATE, kind: 'Quick', errors: { 'entry.quick.kcal': ['At most 10000 kcal.'] } })]

    await open({ name: 'quick', params: { id: 'e-2' }, query: { date: DATE } }, QuickEntryView)

    expect(wrapper.find('[data-test="rejected-notice"]').exists()).toBe(true)
    const kcalField = wrapper.find('[data-test="quick-kcal"]').element.closest('.field')!
    expect(kcalField.textContent).toContain('At most 10000 kcal.')
  })

  it('puts a rejected entry amount error under the amount', async () => {
    appSync.state.rejected = [rejection({ opId: 'op-4', itemKey: 'entry:e-1', type: 'UpsertEntry', date: DATE, kind: 'Food', errors: { 'entry.grams': ['At most 5000 g.'] } })]

    await open({ name: 'entry', params: { id: 'e-1' }, query: { date: DATE } }, EntryEditView)

    expect(wrapper.findAll('.field-error').map((e) => e.text())).toContain('At most 5000 g.')
  })

  it('opens the other food when Fix goes from one food editor to another', async () => {
    const yogurt: FoodView = { ...kefir, id: 'bbbbbbbb-0000-4000-8000-000000000002', name: 'Greek yogurt 2%', kcal: 66 }
    api.getFood.mockImplementation(async (id: string) => (id === yogurt.id ? yogurt : kefir))
    appSync.state.rejected = [rejection({ itemKey: `food:${yogurt.id}`, name: yogurt.name, errors: { 'food.kcal': ['Check the kcal.'] } })]
    router = createRouter({ history: createMemoryHistory(), routes })
    await router.push({ name: 'food', params: { id: FOOD } })
    await router.isReady()
    wrapper = mount(ScreenView, { global: { plugins: [router] }, attachTo: document.body })
    await flushPromises()
    await wrapper.find('[data-test="food-kcal"]').setValue('60')

    await router.push({ name: 'food', params: { id: yogurt.id } })
    await flushPromises()

    expect((wrapper.find('[data-test="food-name"]').element as HTMLInputElement).value).toBe('Greek yogurt 2%')
    expect((wrapper.find('[data-test="food-kcal"]').element as HTMLInputElement).value).toBe('66')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(api.updateFood).toHaveBeenCalledWith(yogurt.id, expect.objectContaining({ name: 'Greek yogurt 2%', kcal: 66 }), expect.anything())
  })
})
