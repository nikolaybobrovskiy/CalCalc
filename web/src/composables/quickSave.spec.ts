// Quick entries in the day list, and the 200-then-PUT rule for a quick entry.
import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import type { EntryCreate, EntryView } from '@/api/types'
import EntryList from '@/components/EntryList.vue'
import { entryDiffers, useSave } from '@/composables/useSave'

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

describe('quick entry save', () => {
  const form: Omit<EntryCreate, 'id'> = {
    date: '2026-11-02', foodId: null, newFood: null, grams: null, portionFraction: null,
    quick: { kcal: 650, protein: 27.6, fat: null, carbs: 52.9, note: 'Lunch' },
  }

  it('treats a stored quick entry with the same values as unchanged', () => {
    const stored = entry({ fat: 0, note: 'Lunch' })

    expect(entryDiffers(stored, form)).toEqual({ date: false, amount: false, food: false })
  })

  it('sees different values, a different date and a food entry', () => {
    expect(entryDiffers(entry({ kcal: 600, note: 'Lunch', fat: 0 }), form).amount).toBe(true)
    expect(entryDiffers(entry({ date: '2026-11-01', note: 'Lunch', fat: 0 }), form).date).toBe(true)
    expect(entryDiffers(entry({ kind: 'Food', foodId: '3' }), form).food).toBe(true)
  })

  it('follows a 200 answer whose values differ with a PUT of the current values', async () => {
    const create = vi.fn().mockResolvedValue({ status: 200, data: entry({ kcal: 500 }) })
    const update = vi.fn().mockResolvedValue(entry())
    const saver = useSave({ create, update, newId: () => 'id-1' })

    const saved = await saver.saveEntry(form)

    expect(saved).not.toBeNull()
    expect(saver.state.value).toBe('saved')
    expect(update).toHaveBeenCalledTimes(1)
    expect(update.mock.calls[0]![0]).toBe('id-1')
    expect(update.mock.calls[0]![1]).toEqual({ date: '2026-11-02', grams: null, portionFraction: null, quick: form.quick })
  })

  it('sends no PUT after a 201 answer or a 200 answer that already matches', async () => {
    const update = vi.fn()
    const created = useSave({ create: vi.fn().mockResolvedValue({ status: 201, data: entry() }), update })
    await created.saveEntry(form)
    const same = useSave({ create: vi.fn().mockResolvedValue({ status: 200, data: entry({ fat: 0, note: 'Lunch' }) }), update })
    await same.saveEntry(form)

    expect(update).not.toHaveBeenCalled()
    expect(created.state.value).toBe('saved')
    expect(same.state.value).toBe('saved')
  })
})
