// Quick entries in the day list.
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import type { EntryView } from '@/api/types'
import EntryList from '@/components/EntryList.vue'

function entry(change: Partial<EntryView> = {}): EntryView {
  return {
    id: 'q1', date: '2026-11-02', kind: 'Quick', foodId: null, foodName: 'Quick entry', note: null, manufacturerName: null,
    grams: null, portionFraction: null, kcal: 650, protein: 27.6, fat: 4.6, carbs: 52.9,
    kcalPerPortion: null, proteinPerPortion: null, fatPerPortion: null, carbsPerPortion: null,
    kcalPer100g: null, proteinPer100g: null, fatPer100g: null, carbsPer100g: null,
    ...change,
  }
}

describe('EntryList with quick entries', () => {
  it('shows "Quick entry" and the quick line with P F C in the food row format', () => {
    const wrapper = mount(EntryList, { props: { entries: [entry()] } })

    const row = wrapper.find('[data-test="entry-row"]')
    expect(row.find('.name').text()).toBe('Quick entry')
    expect(row.find('.amount').text().replace(/\s+/g, ' ')).toBe('quick · 27.6 4.6 52.9')
    expect(row.find('[data-test="entry-kcal"]').text()).toBe('650 kcal')
  })

  it('shows the note in the name line and opens the entry on tap', async () => {
    const quick = entry({ foodName: 'Lunch at work', note: 'Lunch at work' })
    const wrapper = mount(EntryList, { props: { entries: [quick] } })

    expect(wrapper.find('.name').text()).toBe('Lunch at work')
    await wrapper.find('button.open').trigger('click')
    expect(wrapper.emitted('open')?.[0]).toEqual([quick])
  })
})
