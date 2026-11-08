import { afterEach, describe, expect, it } from 'vitest'
import { setLocale } from '@/locale'
import { addDays, dateLabel, formatDate, isValidDate, parseDate, todayLocal } from './date'

afterEach(() => setLocale('en'))

describe('date', () => {
  it('uses the local day just before midnight, not the UTC day', () => {
    // 23:50 local on 3 November. toISOString would give the 3rd or 4th depending on the
    // time zone; the local calendar date is always the 3rd.
    expect(todayLocal(new Date(2026, 10, 3, 23, 50))).toBe('2026-11-03')
  })

  it('uses the local day just after midnight', () => {
    expect(todayLocal(new Date(2026, 10, 4, 0, 10))).toBe('2026-11-04')
  })

  it('formats with leading zeros', () => {
    expect(formatDate(new Date(2026, 0, 5, 9, 0))).toBe('2026-01-05')
  })

  it('adds days across month and year ends', () => {
    expect(addDays('2026-10-31', 1)).toBe('2026-11-01')
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31')
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29')
  })

  it('checks real calendar dates', () => {
    expect(isValidDate('2026-11-01')).toBe(true)
    expect(isValidDate('2026-02-30')).toBe(false)
    expect(isValidDate('1.11.2026')).toBe(false)
  })

  it('uses the selected language for relative and calendar dates without changing date identifiers', () => {
    const now = new Date(2026, 10, 8, 12)
    setLocale('ru')
    expect(dateLabel('2026-11-08', now)).toBe('Сегодня')
    expect(dateLabel('2026-11-07', now)).toBe('Вчера')
    expect(dateLabel('2026-11-09', now)).toBe('Завтра')
    expect(dateLabel('2026-11-03', now)).toBe(parseDate('2026-11-03').toLocaleDateString('ru-RU', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }))
    expect(formatDate(now)).toBe('2026-11-08')
    setLocale('en')
    expect(dateLabel('2026-11-08', now)).toBe('Today')
  })
})
