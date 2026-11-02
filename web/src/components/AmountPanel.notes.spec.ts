// Note 4 for existing foods: a per-portion food logs its amount as a fraction of the portion in the
// amount panel (1/2, 1, 1 1/2 and a number field, default 1), not grams.
import { describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import AmountPanel, { type AmountFood, type AmountValue } from './AmountPanel.vue'

const soup: AmountFood = {
  name: 'Soup', manufacturerName: null, basis: 'PerPortion', kcal: 150, protein: 6, fat: 4, carbs: 20,
  standardPortionGrams: null, portions: [],
}

function mountPanel(food: AmountFood, value: AmountValue) {
  return mount(AmountPanel, {
    props: { food, modelValue: value, autofocus: false, 'onUpdate:modelValue': () => {} },
  })
}

describe('AmountPanel for a per-portion food', () => {
  it('shows fraction buttons and no grams field when the portion has no weight', async () => {
    const panel = mountPanel(soup, { gramsText: '', fraction: 1 })
    await flushPromises()

    expect(panel.find('[data-test="amount-grams"]').exists()).toBe(false)
    expect(panel.find('[data-test="fraction-0.5"]').exists()).toBe(true)
    expect(panel.find('[data-test="fraction-1"]').exists()).toBe(true)
    expect(panel.find('[data-test="fraction-1.5"]').exists()).toBe(true)
    expect((panel.find('[data-test="amount-fraction"]').element as HTMLInputElement).value).toBe('1')
  })

  it('previews the totals of the fraction, not grams', async () => {
    const panel = mountPanel(soup, { gramsText: '', fraction: 0.5 })
    await flushPromises()

    expect(panel.find('[data-test="amount-preview"]').text()).toContain('75 kcal')
  })

  it('saves a fraction: the save button is enabled for a valid fraction only', async () => {
    const panel = mountPanel(soup, { gramsText: '', fraction: 1 })
    await flushPromises()
    expect(panel.find('[data-test="amount-save"]').element.hasAttribute('disabled')).toBe(false)

    // A typed zero is not a fraction: Save stays disabled until a positive fraction is entered.
    const panelZero = mountPanel(soup, { gramsText: '', fraction: 0 })
    await flushPromises()
    expect(panelZero.find('[data-test="amount-save"]').element.hasAttribute('disabled')).toBe(true)
  })
})
