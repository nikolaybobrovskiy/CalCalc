import { afterEach, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import EntryList from './EntryList.vue'
import type { EntryView } from '@/api/types'
import { setLocale } from '@/locale'

afterEach(() => setLocale('en'))
it('localizes the generated quick-entry name but preserves a user-provided note', async () => {
  setLocale('ru')
  const entry: EntryView = {
    id: 'lunch', date: '2026-11-08', kind: 'Quick', foodId: null, foodName: 'Quick entry', note: null,
    manufacturerName: null, grams: null, portionFraction: null, kcal: 650, protein: 27.6, fat: 18, carbs: 52.9,
    kcalPerPortion: null, proteinPerPortion: null, fatPerPortion: null, carbsPerPortion: null,
    kcalPer100g: null, proteinPer100g: null, fatPer100g: null, carbsPer100g: null,
  }
  const wrapper = mount(EntryList, { props: { entries: [entry, { ...entry, id: 'named', note: 'Quick entry' }] } })
  const names = wrapper.findAll('.name').map(element => element.text())
  expect(names).toEqual(['Быстрая запись', 'Quick entry'])
  const rows = wrapper.findAll('[data-test="entry-row"]')
  await rows[0]!.trigger('keydown', { key: 'ArrowLeft' })
  expect(wrapper.find('.delete').attributes('aria-label')).toBe('Удалить Быстрая запись')
  setLocale('en'); await nextTick()
  expect(wrapper.find('.delete').attributes('aria-label')).toBe('Delete Quick entry')
  setLocale('ru'); await nextTick()
  await rows[1]!.trigger('keydown', { key: 'ArrowLeft' })
  expect(wrapper.find('.delete').attributes('aria-label')).toBe('Удалить Quick entry')
  wrapper.unmount()
})
