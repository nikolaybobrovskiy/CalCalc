import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import DateSwitcher from './DateSwitcher.vue'
import { addDays, todayLocal } from '@/lib/date'

describe('DateSwitcher', () => {
  it('puts Today before the right arrow, after the title', () => {
    const wrapper = mount(DateSwitcher, { props: { date: addDays(todayLocal(), -3) } })
    const labels = wrapper.findAll('button').map((b) => b.attributes('aria-label') ?? b.text())
    const today = labels.indexOf('Today')
    const next = labels.indexOf('Next day')
    expect(labels[0]).toBe('Previous day')
    const buttons = wrapper.findAll('button')
    const title = buttons.findIndex((b) => b.attributes('data-test') === 'date-label')
    expect(title).toBe(1)
    expect(today).toBeGreaterThan(title)
    expect(next).toBe(labels.length - 1)
    expect(today).toBe(next - 1)
  })

  it('shows no Today button on today', () => {
    const wrapper = mount(DateSwitcher, { props: { date: todayLocal() } })
    expect(wrapper.findAll('button').map((b) => b.text())).not.toContain('Today')
  })
})
