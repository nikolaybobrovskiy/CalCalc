import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import type { EntryView } from '@/api/types'
import EntryList from './EntryList.vue'

function entry(id = 'a'): EntryView {
  return {
    id, date: '2026-11-08', foodId: 'food', foodName: `Food ${id}`, manufacturerName: null,
    grams: 100, portionFraction: null, kcal: 120, protein: 3, fat: 4, carbs: 18,
    kcalPerPortion: null, proteinPerPortion: null, fatPerPortion: null, carbsPerPortion: null,
    kcalPer100g: 120, proteinPer100g: 3, fatPer100g: 4, carbsPer100g: 18,
  }
}

async function pointer(row: { element: Element }, type: string, x: number, y = 10, extra = {}) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.assign(event, { pointerId: 1, pointerType: 'touch', isPrimary: true, button: 0, clientX: x, clientY: y, ...extra })
  row.element.dispatchEvent(event)
  await nextTick()
  return event
}

async function swipe(row: { element: Element }, from = 200, to = 80, extra = {}) {
  await pointer(row, 'pointerdown', from, 10, extra)
  await pointer(row, 'pointermove', to, 12, extra)
  await pointer(row, 'pointerup', to, 12, extra)
}

describe('EntryList swipe deletion', () => {
  it('keeps a touch swipe active when implicit capture transfers from a child to the row', async () => {
    const wrapper = mount(EntryList, { props: { entries: [entry()] } })
    const row = wrapper.get('[data-test="entry-row"]')
    const child = row.get('.name')
    await pointer(child, 'pointerdown', 200)
    await pointer(child, 'pointermove', 180)
    // Real touch input implicitly captures the initial child. Capturing the row then
    // emits a bubbling lostpointercapture on that child, not a cancellation of the row.
    await pointer(child, 'lostpointercapture', 160)
    await pointer(row, 'pointermove', 100)
    await pointer(row, 'pointerup', 80)
    expect(row.get('.delete').text()).toBe('Delete')
    expect(wrapper.emitted('open')).toBeUndefined()
    expect(wrapper.emitted('delete')).toBeUndefined()
  })

  it('disables deletion while any entry deletion is pending', async () => {
    const wrapper = mount(EntryList, { props: { entries: [entry(), entry('b')], deleting: 'a' } })
    const rows = wrapper.findAll('[data-test="entry-row"]')
    for (const row of rows) {
      await row.get('.open').trigger('keydown', { key: 'ArrowLeft' })
      expect((row.get('.delete').element as HTMLButtonElement).disabled).toBe(true)
      await pointer(row.get('.delete'), 'click', 0, 0, { detail: 0 })
    }
    expect(wrapper.emitted('delete')).toBeUndefined()
    await wrapper.setProps({ deleting: null })
    await rows[1]!.get('.open').trigger('keydown', { key: 'ArrowLeft' })
    expect((rows[1]!.get('.delete').element as HTMLButtonElement).disabled).toBe(false)
    await rows[1]!.get('.delete').trigger('click')
    expect(wrapper.emitted('delete')).toEqual([[entry('b')]])
  })

  it.each(['touch', 'mouse'])('suppresses post-swipe clicks but preserves later %s taps and keyboard activation', async (pointerType) => {
    const item = entry()
    const wrapper = mount(EntryList, { props: { entries: [item] } })
    const row = wrapper.get('[data-test="entry-row"]')
    await swipe(row, 200, 80, { pointerType })
    await pointer(row.get('.open'), 'click', 0, 0, { detail: 1 })
    expect(wrapper.emitted('open')).toBeUndefined()
    await swipe(row, 80, 200, { pointerType })
    expect(wrapper.find('.delete').exists()).toBe(false)
    await pointer(row.get('.open'), 'click', 0, 0, { detail: 1 })
    expect(wrapper.emitted('open')).toBeUndefined()
    await pointer(row, 'pointerdown', 100)
    await pointer(row, 'pointerup', 100)
    await pointer(row.get('.open'), 'click', 0, 0, { detail: 1 })
    await pointer(row.get('.open'), 'click', 0, 0, { detail: 0 })
    expect(wrapper.emitted('open')).toEqual([[item], [item]])
  })

  it('prevents post-swipe clicks from accidentally deleting', async () => {
    const wrapper = mount(EntryList, { props: { entries: [entry()] } })
    const row = wrapper.get('[data-test="entry-row"]')
    await swipe(row)
    await pointer(row.get('.delete'), 'click', 0, 0, { detail: 1 })
    expect(wrapper.emitted('delete')).toBeUndefined()
    await pointer(row.get('.delete'), 'pointerdown', 100)
    await pointer(row.get('.delete'), 'pointerup', 100)
    await pointer(row.get('.delete'), 'click', 0, 0, { detail: 1 })
    expect(wrapper.emitted('delete')).toHaveLength(1)
  })

  it.each(['vertical', 'short', 'cancel', 'lostcapture', 'multiple', 'secondary', 'props'])('ignores %s gestures', async (kind) => {
    const wrapper = mount(EntryList, { props: { entries: [entry()] } })
    const row = wrapper.get('[data-test="entry-row"]')
    await pointer(row, 'pointerdown', 200, 10, kind === 'secondary' ? { button: 2 } : {})
    if (kind === 'multiple') await pointer(row, 'pointerdown', 200, 10, { pointerId: 2, isPrimary: false })
    if (kind === 'props') await wrapper.setProps({ entries: [entry('b')] })
    if (kind === 'cancel') await pointer(row, 'pointercancel', 200)
    if (kind === 'lostcapture') await pointer(row, 'lostpointercapture', 200)
    const target = wrapper.get('[data-test="entry-row"]')
    const move = await pointer(target, 'pointermove', kind === 'short' ? 195 : 80, kind === 'vertical' ? 200 : 12)
    await pointer(target, 'pointerup', kind === 'short' ? 195 : 80, kind === 'vertical' ? 200 : 12)
    expect(wrapper.find('button.delete').exists()).toBe(false)
    expect(move.defaultPrevented).toBe(false)
  })

  it('supports keyboard reveal and dismissal with only one row open', async () => {
    const wrapper = mount(EntryList, { props: { entries: [entry(), entry('b')] } })
    const rows = wrapper.findAll('[data-test="entry-row"]')
    await rows[0]!.get('.open').trigger('keydown', { key: 'ArrowLeft' })
    expect(rows[0]!.get('.open').attributes('aria-expanded')).toBe('true')
    expect(rows[0]!.get('button.delete').attributes('tabindex')).not.toBe('-1')
    await rows[1]!.get('.open').trigger('keydown', { key: 'ArrowLeft' })
    expect(rows[0]!.find('button.delete').exists()).toBe(false)
    await rows[1]!.get('button.delete').trigger('keydown', { key: 'Escape' })
    expect(wrapper.find('button.delete').exists()).toBe(false)
    await rows[0]!.get('.open').trigger('keydown', { key: 'ArrowLeft' })
    await rows[0]!.get('.open').trigger('keydown', { key: 'ArrowRight' })
    expect(wrapper.find('button.delete').exists()).toBe(false)
  })

  it('reveals an explicit Delete action only after a left swipe without deleting', async () => {
    const item = entry()
    const wrapper = mount(EntryList, { props: { entries: [item] } })
    expect(wrapper.find('button.delete').exists()).toBe(false)
    await swipe(wrapper.get('[data-test="entry-row"]'))
    expect(wrapper.get('button.delete').text()).toBe('Delete')
    expect(wrapper.emitted('delete')).toBeUndefined()
    await wrapper.get('button.delete').trigger('click')
    expect(wrapper.emitted('delete')).toEqual([[item]])
  })
})
