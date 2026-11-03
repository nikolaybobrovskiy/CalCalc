// Round-1 review defects of the portion work (notes 4 and 5): one spec each.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { h, type Component } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { EntryCreate, EntryUpdate, EntryView, FoodSearchItem, FoodView } from '@/api/types'
import type { FoodDraft } from '@/lib/foodDraft'
import FoodForm from '@/components/FoodForm.vue'
import AmountPanel, { type AmountFood, type AmountValue } from '@/components/AmountPanel.vue'
import EntryList from '@/components/EntryList.vue'
import { SEARCH_DEBOUNCE_MS } from '@/composables/useFoodSearch'
import { hasUnsavedChanges } from '@/composables/useUnsavedChanges'
import { forPortionAmount, portionLabel } from '@/lib/nutrition'
import AddView from './AddView.vue'
import EntryEditView from './EntryEditView.vue'

const api = vi.hoisted(() => ({
  searchFoods: vi.fn(),
  searchManufacturers: vi.fn(),
  createEntry: vi.fn(),
  updateEntry: vi.fn(),
  setFavorite: vi.fn(),
  getDay: vi.fn(),
  getFood: vi.fn(),
  deleteEntry: vi.fn(),
}))

vi.mock('@/data/repo', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/data/repo')>()
  return { ...original, ...api }
})

const DATE = '2026-10-28'
const Stub: Component = { render: () => h('p', 'day screen') }
let router: Router
let wrapper: VueWrapper

const SOUP: FoodSearchItem = {
  id: '12', name: 'Soup', manufacturerId: null, manufacturerName: null, isFavorite: false,
  basis: 'PerPortion', kcal: 150, protein: 6, fat: 4, carbs: 20, standardPortionGrams: null, portions: [],
}

function entryView(overrides: Partial<EntryView> = {}): EntryView {
  return {
    id: 'e1', date: DATE, foodId: '12', foodName: 'Soup', manufacturerName: null,
    grams: null, portionFraction: 1, kcal: 150, protein: 6, fat: 4, carbs: 20,
    kcalPerPortion: 150, proteinPerPortion: 6, fatPerPortion: 4, carbsPerPortion: 20,
    kcalPer100g: null, proteinPer100g: null, fatPer100g: null, carbsPer100g: null,
    ...overrides,
  }
}

async function openAdd(): Promise<void> {
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'today', component: Stub },
      { path: '/day/:date', name: 'day', component: Stub },
      { path: '/add', name: 'add', component: AddView },
      { path: '/food/:id', name: 'food', component: Stub },
    ],
  })
  await router.push({ name: 'today' })
  await router.push({ name: 'add', query: { date: DATE } })
  await router.isReady()
  wrapper = mount(RouterView, { global: { plugins: [router] }, attachTo: document.body })
  await flushPromises()
}

async function pickSoup(): Promise<void> {
  api.searchFoods.mockResolvedValue([SOUP])
  await wrapper.find('[data-test="search-input"]').setValue('soup')
  await new Promise((resolve) => setTimeout(resolve, SEARCH_DEBOUNCE_MS + 50))
  await flushPromises()
  await wrapper.find('[data-test="food-result"] .pick').trigger('click')
  await flushPromises()
}

async function openEdit(entry: EntryView, food: Partial<FoodView>): Promise<void> {
  api.getDay.mockResolvedValue({ date: DATE, totals: { kcal: entry.kcal, protein: 0, fat: 0, carbs: 0 }, entries: [entry] })
  api.getFood.mockResolvedValue({ ...SOUP, source: 'Manual', isArchived: false, ...food })
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'today', component: Stub },
      { path: '/entry/:id', name: 'entry', component: EntryEditView },
      { path: '/food/:id', name: 'food', component: Stub },
    ],
  })
  await router.push({ name: 'today' })
  await router.push({ name: 'entry', params: { id: entry.id }, query: { date: DATE } })
  await router.isReady()
  wrapper = mount(RouterView, { global: { plugins: [router] }, attachTo: document.body })
  await flushPromises()
}

afterEach(() => {
  wrapper?.unmount()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe('portion defects: Add screen', () => {
  beforeEach(() => {
    api.searchManufacturers.mockResolvedValue([])
    api.searchFoods.mockResolvedValue([])
  })

  // Defect 1
  it('saves the default 1 portion of a per-portion food without touching the amount', async () => {
    const creates: EntryCreate[] = []
    api.createEntry.mockImplementation(async (body: EntryCreate) => {
      creates.push(structuredClone(body))
      return { status: 201, data: entryView() }
    })
    await openAdd()
    await pickSoup()

    expect((wrapper.find('[data-test="amount-fraction"]').element as HTMLInputElement).value).toBe('1')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(creates).toHaveLength(1)
    expect(creates[0]).toMatchObject({ foodId: '12', grams: null, portionFraction: 1 })
    expect(wrapper.text()).not.toContain('Enter a number of grams.')
  })

  // Defect 8
  it('counts a changed fraction as an unsaved change', async () => {
    await openAdd()
    await pickSoup()
    expect(hasUnsavedChanges.value).toBe(false)

    await wrapper.find('[data-test="fraction-0.5"]').trigger('click')
    await flushPromises()
    expect(hasUnsavedChanges.value).toBe(true)
  })

  // Defect 6
  it('does not turn a blank create-and-log fraction into 1', async () => {
    api.searchFoods.mockResolvedValue([])
    api.createEntry.mockResolvedValue({ status: 201, data: entryView() })
    await openAdd()
    await wrapper.find('[data-test="search-input"]').setValue('Soup')
    await new Promise((resolve) => setTimeout(resolve, SEARCH_DEBOUNCE_MS + 50))
    await flushPromises()
    await wrapper.find('[data-test="create-food"]').trigger('click')
    await flushPromises()
    await wrapper.find('[data-test="basis-perportion"]').trigger('click')
    for (const [key, value] of [['kcal', '150'], ['protein', '6'], ['fat', '4'], ['carbs', '20']]) {
      await wrapper.find(`[data-test="food-${key}"]`).setValue(value)
    }
    await wrapper.find('[data-test="food-amount"]').setValue('')
    await wrapper.find('form[novalidate]').trigger('submit')
    await flushPromises()

    expect(api.createEntry).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('Enter a number of portions.')

    await wrapper.find('[data-test="food-fraction-1.5"]').trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain('Enter a number of portions.')
  })
})

function draftOf(overrides: Partial<FoodDraft> = {}): FoodDraft {
  return {
    name: 'Soup', manufacturer: null, basis: 'PerPortion', kcal: '150', protein: '6', fat: '4', carbs: '20',
    standardPortionGrams: '250', isFavorite: false, source: 'Manual', portions: [], barcode: '',
    amountGrams: '', amountFraction: 1, standardPortion: false, ...overrides,
  }
}

describe('portion defects: create form', () => {
  // Defect 5
  it('clears a ticked Standard portion box and unlocks the amount when the weight is cleared', async () => {
    const form = mount(FoodForm, {
      props: { mode: 'log', modelValue: draftOf({ basis: 'Per100g', standardPortion: true }), 'onUpdate:modelValue': () => {} },
    })
    await form.setProps({ modelValue: { ...draftOf({ basis: 'Per100g', standardPortion: true }), standardPortionGrams: '' } })
    await flushPromises()

    expect(form.find('[data-test="standard-portion"]').exists()).toBe(false)
    expect((form.find('[data-test="food-amount"]').element as HTMLInputElement).disabled).toBe(false)
    form.unmount()
  })
})

describe('portion defects: amount panel and texts', () => {
  const noodles: AmountFood = {
    name: 'Noodles', manufacturerName: null, basis: 'PerPortion', kcal: 150, protein: 6, fat: 4, carbs: 20,
    standardPortionGrams: null, portions: [],
  }

  // Defect 4
  it('keeps a quarter portion as typed and previews 37.5 kcal', async () => {
    const panel = mount(AmountPanel, {
      props: { food: noodles, modelValue: { gramsText: '', fraction: 0.25 }, autofocus: false, 'onUpdate:modelValue': () => {} },
    })
    await flushPromises()
    expect((panel.find('[data-test="amount-fraction"]').element as HTMLInputElement).value).toBe('0.25')
    expect(panel.find('[data-test="amount-preview"]').text()).toContain('37.5 kcal')
    panel.unmount()
  })

  it('previews a weighted per-portion food through the three rounding steps', () => {
    const food = { basis: 'PerPortion' as const, kcal: 100, protein: 0, fat: 0, carbs: 0, standardPortionGrams: 300 }
    expect(forPortionAmount(food, 10).kcal).toBe(999)
  })

  // Defect 7
  it('turns a named portion into a fraction for a per-portion food with a weight, and hides it without one', async () => {
    const food: AmountFood = { ...noodles, standardPortionGrams: 300, portions: [{ id: '1', name: 'bowl', grams: 450 }] }
    const updates: AmountValue[] = []
    const panel = mount(AmountPanel, {
      props: { food, modelValue: { gramsText: '', fraction: 1 }, autofocus: false, 'onUpdate:modelValue': (v: AmountValue) => updates.push(v) },
    })
    await flushPromises()
    await panel.find('[data-test="portion-bowl"]').trigger('click')
    expect(updates.at(-1)).toEqual({ gramsText: '', fraction: 1.5 })
    panel.unmount()

    const bare = mount(AmountPanel, {
      props: { food: { ...noodles, portions: [{ id: '1', name: 'bowl', grams: 450 }] }, modelValue: { gramsText: '', fraction: 1 }, autofocus: false },
    })
    await flushPromises()
    expect(bare.find('[data-test="portion-bowl"]').exists()).toBe(false)
    bare.unmount()
  })

  // Defect 9
  it('writes portions as 1 portion, 1/2 portion and 1 1/2 portion', () => {
    expect(portionLabel(1)).toBe('1 portion')
    expect(portionLabel(0.5)).toBe('1/2 portion')
    expect(portionLabel(1.5)).toBe('1 1/2 portion')
    const list = mount(EntryList, { props: { entries: [entryView({ portionFraction: 0.5 })] } })
    expect(list.text()).toContain('1/2 portion')
    expect(list.text()).not.toContain('0.5 portion')
    list.unmount()
  })
})

describe('portion defects: entry editor', () => {
  // Defect 2
  it('previews a portion-only entry from its stored one-portion values', async () => {
    await openEdit(entryView(), {})
    await wrapper.find('[data-test="fraction-1.5"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-test="amount-preview"]').text()).toContain('225 kcal')
  })

  // Round 2: an entry logged in grams stays in grams when its food lost the weight, and previews from its own snapshot.
  it('keeps a grams entry in grams when the per-portion food no longer has a weight', async () => {
    await openEdit(
      entryView({ grams: 150, portionFraction: null, kcal: 49.9, kcalPer100g: 33.3, proteinPer100g: 0, fatPer100g: 0, carbsPer100g: 0, kcalPerPortion: null }),
      { standardPortionGrams: null },
    )
    expect(wrapper.find('[data-test="amount-grams"]').exists()).toBe(true)
    await wrapper.find('[data-test="amount-grams"]').setValue('3000')
    expect(wrapper.find('[data-test="amount-preview"]').text()).toContain('999 kcal')
  })

  it('previews a weighted per-portion edit through the entry snapshot: 10 portions of 100 kcal per 300 g is 999', async () => {
    await openEdit(
      entryView({ grams: 150, portionFraction: 0.5, kcal: 50, kcalPer100g: 33.3, proteinPer100g: 0, fatPer100g: 0, carbsPer100g: 0, kcalPerPortion: null }),
      { standardPortionGrams: 300, kcal: 100 },
    )
    await wrapper.find('[data-test="amount-fraction"]').setValue('10')
    expect(wrapper.find('[data-test="amount-preview"]').text()).toContain('999 kcal')
  })

  // Defect 3
  it('edits a weighted per-portion entry in portions, not grams, and sends a fraction', async () => {
    const updates: EntryUpdate[] = []
    api.updateEntry.mockImplementation(async (_id: string, body: EntryUpdate) => {
      updates.push(structuredClone(body))
      return entryView()
    })
    await openEdit(
      entryView({ grams: 300, portionFraction: 1, kcalPerPortion: null, proteinPerPortion: null, fatPerPortion: null, carbsPerPortion: null }),
      { standardPortionGrams: 300 },
    )
    expect(wrapper.find('[data-test="amount-grams"]').exists()).toBe(false)

    await wrapper.find('[data-test="fraction-0.5"]').trigger('click')
    expect(wrapper.find('[data-test="amount-preview"]').text()).toContain('75 kcal')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(updates[0]).toMatchObject({ grams: null, portionFraction: 0.5 })
  })
})

describe('portion defects: round 2', () => {
  it('logs a per-portion food with a weight by fraction in the create form', async () => {
    const draft = draftOf({ basis: 'PerPortion', standardPortionGrams: '300' })
    const form = mount(FoodForm, { props: { mode: 'log', modelValue: draft, 'onUpdate:modelValue': () => {} } })
    await flushPromises()
    expect(form.find('[data-test="food-fraction-0.5"]').exists()).toBe(true)
    expect(form.text()).not.toContain('Amount eaten, g')
    form.unmount()
  })

  it('does not offer the checkbox for text that is not a weight', async () => {
    const form = mount(FoodForm, { props: { mode: 'log', modelValue: draftOf({ basis: 'Per100g', standardPortionGrams: 'abc' }), 'onUpdate:modelValue': () => {} } })
    await flushPromises()
    expect(form.find('[data-test="standard-portion"]').exists()).toBe(false)
    form.unmount()
  })
})

describe('portion defects: round 3', () => {
  it('keeps half-typed "0." in the fraction field of the amount panel', async () => {
    const value: AmountValue = { gramsText: '', fraction: 1 }
    const panel = mount(AmountPanel, {
      props: {
        food: { name: 'Noodles', manufacturerName: null, basis: 'PerPortion' as const, kcal: 150, protein: 6, fat: 4, carbs: 20, standardPortionGrams: null, portions: [] },
        modelValue: value,
        autofocus: false,
        'onUpdate:modelValue': (v: AmountValue) => panel.setProps({ modelValue: v }),
      },
    })
    const input = panel.find('[data-test="amount-fraction"]')
    await input.setValue('0.')
    await flushPromises()
    expect((input.element as HTMLInputElement).value).toBe('0.')
    await input.setValue('0.25')
    expect(panel.find('[data-test="amount-preview"]').text()).toContain('37.5 kcal')
    panel.unmount()
  })

  it('keeps half-typed "0." in the create form fraction field', async () => {
    const draft = draftOf({ standardPortionGrams: '' })
    const form = mount(FoodForm, {
      props: { mode: 'log' as const, modelValue: draft, 'onUpdate:modelValue': (v: FoodDraft) => form.setProps({ modelValue: v }) },
    })
    const input = form.find('[data-test="food-amount"]')
    await input.setValue('0.')
    await flushPromises()
    expect((input.element as HTMLInputElement).value).toBe('0.')
    form.unmount()
  })

  it('keeps a named portion exactly: 100 g of a 3000 g portion converts back to 100 g', async () => {
    const updates: AmountValue[] = []
    const panel = mount(AmountPanel, {
      props: {
        food: { name: 'Pot', manufacturerName: null, basis: 'PerPortion', kcal: 3000, protein: 0, fat: 0, carbs: 0, standardPortionGrams: 3000, portions: [{ id: '1', name: 'spoon', grams: 100 }] },
        modelValue: { gramsText: '', fraction: 1 },
        autofocus: false,
        'onUpdate:modelValue': (v: AmountValue) => updates.push(v),
      },
    })
    await panel.find('[data-test="portion-spoon"]').trigger('click')
    const fraction = updates.at(-1)!.fraction!
    expect(Math.round(fraction * 3000)).toBe(100)
    panel.unmount()
  })

  it('opens an untouched weighted entry at its stored amount even after the food weight changed', async () => {
    await openEdit(
      entryView({ grams: 100, portionFraction: 1, kcal: 100, kcalPer100g: 100, proteinPer100g: 0, fatPer100g: 0, carbsPer100g: 0, kcalPerPortion: null }),
      { standardPortionGrams: 200, kcal: 200 },
    )
    expect(wrapper.find('[data-test="amount-preview"]').text()).toContain('100 kcal')
  })
})
