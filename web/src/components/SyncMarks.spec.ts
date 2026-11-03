// Markers on the day list and the food results for items whose changes are not on the server yet
// (pending) or were not accepted (rejected) (design: Offline sync, UI states).
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import type { EntryView, FoodSearchItem } from '@/api/types'
import EntryList from './EntryList.vue'
import FoodResultList from './FoodResultList.vue'

function entry(id: string, foodName: string): EntryView {
  return {
    id, date: '2026-11-03', kind: 'Food', foodId: 'f-1', foodName, note: null, manufacturerName: null,
    grams: 180, portionFraction: null, kcal: 198, protein: 7.6, fat: 2, carbs: 38.3,
    kcalPerPortion: null, proteinPerPortion: null, fatPerPortion: null, carbsPerPortion: null,
    kcalPer100g: 110, proteinPer100g: 4.2, fatPer100g: 1.1, carbsPer100g: 21.3,
  }
}

function food(id: string, name: string): FoodSearchItem {
  return {
    id, name, manufacturerId: null, manufacturerName: null, isFavorite: false,
    basis: 'Per100g', kcal: 110, protein: 4.2, fat: 1.1, carbs: 21.3, standardPortionGrams: null, portions: [],
  }
}

describe('sync markers', () => {
  it('marks day entries that wait to be sent and those the server did not accept', () => {
    const wrapper = mount(EntryList, {
      props: {
        entries: [entry('e-1', 'Buckwheat'), entry('e-2', 'Kefir 2.5%'), entry('e-3', 'Apple')],
        marks: { 'e-1': 'pending', 'e-3': 'rejected' },
      },
    })

    const marks = wrapper.findAll('[data-test="entry-row"]').map((row) => {
      const mark = row.find('[data-test="sync-mark"]')
      return mark.exists() ? [mark.classes().filter((c) => c !== 'sync-mark'), mark.attributes('title')] : null
    })
    expect(marks).toEqual([
      [['pending'], 'Not synced yet'],
      null,
      [['rejected'], 'Not accepted by the server: open it to fix or discard the change'],
    ])
  })

  it('shows no markers without marks', () => {
    const wrapper = mount(EntryList, { props: { entries: [entry('e-1', 'Buckwheat')] } })
    expect(wrapper.find('[data-test="sync-mark"]').exists()).toBe(false)
  })

  it('marks food results the same way', () => {
    const wrapper = mount(FoodResultList, {
      props: { items: [food('f-1', 'Buckwheat'), food('f-2', 'Kefir 2.5%')], marks: { 'f-2': 'rejected' } },
    })

    const marks = wrapper.findAll('[data-test="food-result"]').map((row) => row.find('[data-test="sync-mark"]').exists())
    expect(marks).toEqual([false, true])
    expect(wrapper.find('[data-test="sync-mark"]').classes()).toContain('rejected')
  })
})
