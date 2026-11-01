// The food editor starts from the food's own manufacturer (id and name), so saving keeps it,
// even when that manufacturer is archived and no longer shows in manufacturer search.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { h } from 'vue'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { FoodInput, FoodView } from '@/api/types'
import FoodEditView from './FoodEditView.vue'

const api = vi.hoisted(() => ({
  getFood: vi.fn(),
  updateFood: vi.fn(),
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

async function open(food: FoodView): Promise<void> {
  api.getFood.mockResolvedValue(food)
  api.updateFood.mockImplementation(async (_id: number, input: FoodInput) => ({ ...food, kcal: input.kcal ?? food.kcal }))
  const Stub = { render: () => h('p', 'day screen') }
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'today', component: Stub },
      { path: '/food/:id', name: 'food', component: FoodEditView },
    ],
  })
  await router.push({ name: 'food', params: { id: food.id } })
  await router.isReady()
  wrapper = mount(RouterView, { global: { plugins: [router] } })
  await flushPromises()
}

describe('FoodEditView manufacturer', () => {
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
})
