// Stage 1 user-test notes on the Add screen: Enter creates (note 1), the standard portion
// checkbox (note 2), focus after picking the basis (note 3), the fraction amount for a per-portion
// food (note 4) and the stale "Enter a number of grams." error (note 6).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { h, type Component } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { EntryCreate, EntryView, FoodSearchItem } from '@/api/types'
import type { FoodDraft } from '@/lib/foodDraft'
import FoodForm from '@/components/FoodForm.vue'
import { SEARCH_DEBOUNCE_MS } from '@/composables/useFoodSearch'
import { useToasts } from '@/composables/useToasts'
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

const DATE = '2026-10-28'
const Stub: Component = { render: () => h('p', 'day screen') }

let router: Router
let wrapper: VueWrapper
let creates: EntryCreate[]

function saved(overrides: Partial<EntryView> = {}): EntryView {
  return {
    id: 'x', date: DATE, foodId: '12', foodName: 'Soup', manufacturerName: null,
    grams: null, portionFraction: 1, kcal: 150, protein: 6, fat: 4, carbs: 20, kcalPerPortion: null, proteinPerPortion: null, fatPerPortion: null, carbsPerPortion: null, kcalPer100g: null, proteinPer100g: null, fatPer100g: null, carbsPer100g: null,
    ...overrides,
  }
}

async function openAddView(): Promise<void> {
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'today', component: Stub },
      { path: '/day/:date', name: 'day', component: Stub },
      { path: '/add', name: 'add', component: AddView },
    ],
  })
  await router.push({ name: 'today' })
  await router.push({ name: 'add', query: { date: DATE } })
  await router.isReady()
  wrapper = mount(RouterView, { global: { plugins: [router] }, attachTo: document.body })
  await flushPromises()
}

/** Types a search that finds nothing, so the "Create" row appears. */
async function searchNothing(text: string): Promise<void> {
  api.searchFoods.mockResolvedValue([])
  await wrapper.find('[data-test="search-input"]').setValue(text)
  await new Promise((resolve) => setTimeout(resolve, SEARCH_DEBOUNCE_MS + 50))
  await flushPromises()
}

const FOOD: FoodSearchItem = {
  id: '12', name: 'Soup', manufacturerId: null, manufacturerName: null, isFavorite: false,
  basis: 'Per100g', kcal: 60, protein: 3, fat: 2, carbs: 8, standardPortionGrams: null, portions: [],
}

describe('AddView user-test notes', () => {
  beforeEach(() => {
    creates = []
    api.searchFoods.mockResolvedValue([])
    api.searchManufacturers.mockResolvedValue([])
    api.createEntry.mockImplementation(async (body: EntryCreate) => {
      creates.push(structuredClone(body))
      return { status: 201, data: saved() }
    })
    const { dismiss, toasts } = useToasts()
    toasts.slice().forEach((toast) => dismiss(toast.id))
  })

  afterEach(() => {
    wrapper?.unmount()
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  // Note 1: Enter creates.
  it('opens the create form when Enter is pressed and the search found nothing', async () => {
    await openAddView()
    await searchNothing('Syrniki')

    await wrapper.find('[data-test="search-input"]').trigger('keydown', { key: 'Enter' })
    await flushPromises()

    expect(wrapper.find('[data-test="food-name"]').element).toHaveProperty('value', 'Syrniki')
    expect(wrapper.find('[data-test="food-kcal"]').exists()).toBe(true)
  })

  it('keeps Enter as before when the search has results: no create form opens', async () => {
    await openAddView()
    api.searchFoods.mockResolvedValue([FOOD])
    await wrapper.find('[data-test="search-input"]').setValue('sou')
    await new Promise((resolve) => setTimeout(resolve, SEARCH_DEBOUNCE_MS + 50))
    await flushPromises()

    await wrapper.find('[data-test="search-input"]').trigger('keydown', { key: 'Enter' })
    await flushPromises()

    expect(wrapper.find('[data-test="food-name"]').exists()).toBe(false)
    expect(wrapper.findAll('[data-test="food-result"]')).toHaveLength(1)
  })

  // Note 2: the standard portion checkbox shows only for a per-100 g food with a portion weight
  // (never for a per-portion food), and ticking it disables the amount at one standard portion.
  it('hides the standard portion checkbox for a per-100 g food with no weight', async () => {
    await openAddView()
    await searchNothing('Soup')
    await wrapper.find('[data-test="create-food"]').trigger('click')
    await flushPromises()

    expect(wrapper.find('[data-test="standard-portion"]').exists()).toBe(false)
  })

  it('shows the checkbox with a weight; ticking it disables the amount and sets one portion in grams', async () => {
    await openAddView()
    await searchNothing('Soup')
    await wrapper.find('[data-test="create-food"]').trigger('click')
    await flushPromises()
    await wrapper.find('[data-test="food-portion"]').setValue('250')
    await wrapper.find('[data-test="food-kcal"]').setValue('120')
    await wrapper.find('[data-test="food-protein"]').setValue('6')
    await wrapper.find('[data-test="food-fat"]').setValue('4')
    await wrapper.find('[data-test="food-carbs"]').setValue('20')

    const box = wrapper.find('[data-test="standard-portion"]')
    expect(box.exists()).toBe(true)
    // The checkbox sits below the amount input.
    const amountInput = wrapper.find('[data-test="food-amount"]').element
    expect(amountInput.compareDocumentPosition(box.element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await box.setValue(true)
    await flushPromises()

    const amount = wrapper.find('[data-test="food-amount"]')
    expect(amount.element.hasAttribute('disabled')).toBe(true)
    expect((amount.element as HTMLInputElement).value).toBe('250')

    // The portion weight changes, so the amount follows it.
    await wrapper.find('[data-test="food-portion"]').setValue('300')
    await flushPromises()
    expect((wrapper.find('[data-test="food-amount"]').element as HTMLInputElement).value).toBe('300')
  })

  it('drops a ticked checkbox when the basis becomes per portion, leaving an editable amount of 1', async () => {
    await openAddView()
    await searchNothing('Soup')
    await wrapper.find('[data-test="create-food"]').trigger('click')
    await flushPromises()
    await wrapper.find('[data-test="food-portion"]').setValue('250')
    await wrapper.find('[data-test="standard-portion"]').setValue(true)
    await flushPromises()

    await wrapper.find('[data-test="basis-perportion"]').trigger('click')
    await flushPromises()

    expect(wrapper.find('[data-test="standard-portion"]').exists()).toBe(false)
    const amount = wrapper.find('[data-test="food-amount"]')
    expect(amount.element.hasAttribute('disabled')).toBe(false)
    expect((amount.element as HTMLInputElement).value).toBe('1')
    expect(wrapper.find('[data-test="food-fraction-0.5"]').element.hasAttribute('disabled')).toBe(false)
  })

  // Note 3: pressing a basis button moves focus to the Kcal field.
  it('moves focus to Kcal when "per 100 g" or "per portion" is pressed', async () => {
    await openAddView()
    await searchNothing('Soup')
    await wrapper.find('[data-test="create-food"]').trigger('click')
    await flushPromises()

    await wrapper.find('[data-test="basis-perportion"]').trigger('click')
    await flushPromises()
    expect(document.activeElement?.id).toBe('food-kcal')

    await wrapper.find('[data-test="basis-per100g"]').trigger('click')
    await flushPromises()
    expect(document.activeElement?.id).toBe('food-kcal')
  })

  // Note 4: a per-portion food logs a fraction of the portion, default 1, with 1/2 1 1½ buttons.
  it('logs a per-portion food with no weight by fraction: default 1 portion, fraction buttons, then a saved entry', async () => {
    await openAddView()
    await searchNothing('Soup')
    await wrapper.find('[data-test="create-food"]').trigger('click')
    await flushPromises()
    await wrapper.find('[data-test="basis-perportion"]').trigger('click')
    await wrapper.find('[data-test="food-name"]').setValue('Soup')
    await wrapper.find('[data-test="food-kcal"]').setValue('150')
    await wrapper.find('[data-test="food-protein"]').setValue('6')
    await wrapper.find('[data-test="food-fat"]').setValue('4')
    await wrapper.find('[data-test="food-carbs"]').setValue('20')
    await flushPromises()

    // Per portion: no checkbox; the amount is a fraction, default 1, not grams.
    expect(wrapper.find('[data-test="standard-portion"]').exists()).toBe(false)
    expect((wrapper.find('[data-test="food-amount"]').element as HTMLInputElement).value).toBe('1')

    await wrapper.find('[data-test="food-fraction-0.5"]').trigger('click')
    await flushPromises()
    expect((wrapper.find('[data-test="food-amount"]').element as HTMLInputElement).value).toBe('0.5')

    await wrapper.find('[data-test="food-fraction-0.5"]').trigger('click')
    await wrapper.find('form[novalidate]').trigger('submit')
    await flushPromises()

    expect(creates).toHaveLength(1)
    expect(creates[0]).toMatchObject({ grams: null, portionFraction: 0.5 })
    expect(creates[0].newFood?.standardPortionGrams).toBeNull()
  })

  // Note 6: the "Enter a number of grams." error clears when a valid amount is entered.
  it('clears "Enter a number of grams." once a valid amount is typed after a failed Save', async () => {
    await openAddView()
    await searchNothing('Soup')
    await wrapper.find('[data-test="create-food"]').trigger('click')
    await flushPromises()
    await wrapper.find('[data-test="food-kcal"]').setValue('150')
    await wrapper.find('[data-test="food-protein"]').setValue('6')
    await wrapper.find('[data-test="food-fat"]').setValue('4')
    await wrapper.find('[data-test="food-carbs"]').setValue('20')
    await wrapper.find('[data-test="food-amount"]').setValue('')
    await wrapper.find('form[novalidate]').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Enter a number of grams.')

    await wrapper.find('[data-test="food-amount"]').setValue('230')
    await flushPromises()
    expect(wrapper.text()).not.toContain('Enter a number of grams.')
  })
})

// The FoodForm component on its own, for the checkbox and the fraction input in isolation.
describe('FoodForm standard portion and fraction amount', () => {
  it('keeps the disabled amount in step with the checked standard portion', async () => {
    const draft: FoodDraft = { name: 'Soup', manufacturer: null, basis: 'Per100g', kcal: '60', protein: '3', fat: '2', carbs: '8', standardPortionGrams: '250', isFavorite: false, source: 'Manual', portions: [], barcode: '', amountGrams: '', amountFraction: 1, standardPortion: false }
    const form = mount(FoodForm, { props: { mode: 'log', modelValue: draft } })
    await form.find('[data-test="standard-portion"]').setValue(true)
    await flushPromises()
    expect((form.find('[data-test="food-amount"]').element as HTMLInputElement).disabled).toBe(true)
    expect((form.find('[data-test="food-amount"]').element as HTMLInputElement).value).toBe('250')
    form.unmount()
  })
})
